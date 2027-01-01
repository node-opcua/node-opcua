import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AddressSpace, PseudoSession, type UAFile } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import type { UInt64 } from "node-opcua-basic-types";
import { BinaryStream } from "node-opcua-binary-stream";
import { VariableIds } from "node-opcua-constants";
import { DataValue, type DataValueOptions } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { nodesets } from "node-opcua-nodesets";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { DataType, VariantArrayType } from "node-opcua-variant";
import should from "should";
import { ClientFile, installFileType, OpenFileMode, readFile } from "../dist/index.js";

const CONTENT = "0123456789";

describe("ClientFile: the Size and the OpenCount that a server can answer", () => {
    let addressSpace: AddressSpace;
    let tempFolder: string;
    let nextId = 1;

    before(async () => {
        addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard]);
        addressSpace.registerNamespace("Own");
        tempFolder = fs.mkdtempSync(path.join(os.tmpdir(), "client-file-size-"));
    });
    after(() => {
        addressSpace.dispose();
        fs.rmSync(tempFolder, { recursive: true, force: true });
    });

    /**
     * a real file behind a session that can give another answer for a Variable, and that can act
     * before each Read of the file
     */
    function makeClientFile({ content = CONTENT, maxChunkSize }: { content?: string; maxChunkSize?: number } = {}) {
        const id = nextId++;
        const filename = path.join(tempFolder, `file${id}.txt`);
        fs.writeFileSync(filename, content);
        const file = addressSpace.findObjectType("FileType")!.instantiate({
            browseName: `ClientFile${id}`,
            organizedBy: addressSpace.rootFolder.objects.server
        }) as UAFile;
        installFileType(file, { filename, maxChunkSize });

        const session = new PseudoSession(addressSpace);

        const answers = new Map<string, DataValueOptions>();
        const originalRead = session.read.bind(session) as (request: unknown) => Promise<DataValue>;
        Object.defineProperty(session, "read", {
            value: async (request: { nodeId: { toString(): string } }) => {
                const answer = answers.get(request.nodeId.toString());
                return answer ? new DataValue(answer) : await originalRead(request);
            }
        });

        /** the length that each Read asks for */
        const lengths: number[] = [];
        const hooks: {
            beforeRead?: (index: number) => void;
            afterOpen?: () => void;
            nullWhenEmpty?: boolean;
            refuseClose?: boolean;
        } = {};
        type Call = { methodId: { toString(): string }; inputArguments: { value: number }[] };
        const originalCall = session.call.bind(session) as unknown as (
            request: Call
        ) => Promise<{ outputArguments: { value: Buffer | null }[] }>;
        Object.defineProperty(session, "call", {
            value: async (request: Call) => {
                const isRead = request.methodId.toString() === file.read.nodeId.toString();
                if (isRead) {
                    hooks.beforeRead?.(lengths.length);
                    lengths.push(request.inputArguments[1].value);
                }
                const result = await originalCall(request);
                if (request.methodId.toString() === file.open.nodeId.toString()) hooks.afterOpen?.();
                if (request.methodId.toString() === file.close.nodeId.toString() && hooks.refuseClose) {
                    return { statusCode: StatusCodes.BadUnexpectedError };
                }
                if (isRead && hooks.nullWhenEmpty && result.outputArguments[0].value?.length === 0) {
                    result.outputArguments[0].value = null;
                }
                return result;
            }
        });

        const setSize = (value: UInt64, statusCode: StatusCode = StatusCodes.Good) =>
            answers.set(file.size.nodeId.toString(), {
                statusCode,
                value: { arrayType: VariantArrayType.Scalar, dataType: DataType.UInt64, value }
            });
        const clientFile = new ClientFile(session, file.nodeId);
        const openCount = () => file.openCount.readValue().value.value as number;
        return { answers, clientFile, file, filename, hooks, lengths, openCount, setSize };
    }

    const text = async (buffer: Promise<Buffer>) => (await buffer).toString();

    for (const statusCode of [StatusCodes.BadUserAccessDenied, StatusCodes.BadDataUnavailable, StatusCodes.Uncertain]) {
        it(`${statusCode.name}: size, openCount and readFile fail with the status`, async () => {
            const { answers, clientFile, file, lengths, openCount } = makeClientFile();
            answers.set(file.size.nodeId.toString(), { statusCode });
            answers.set(file.openCount.nodeId.toString(), { statusCode });

            await should(clientFile.size()).be.rejectedWith({ message: new RegExp(`Size.*${statusCode.name}`) });
            await should(clientFile.openCount()).be.rejectedWith({ message: new RegExp(`OpenCount.*${statusCode.name}`) });
            await should(readFile(clientFile)).be.rejectedWith({ message: new RegExp(`Size.*${statusCode.name}`) });
            // the file does not stay open
            should(lengths).eql([]);
            should(openCount()).eql(0);
            should(clientFile.fileHandle).eql(0);
        });
    }

    for (const statusCode of [StatusCodes.Good, StatusCodes.GoodNoData]) {
        it(`${statusCode.name} without a value: size and openCount fail with the status`, async () => {
            const { answers, clientFile, file } = makeClientFile();
            answers.set(file.size.nodeId.toString(), { statusCode });
            answers.set(file.openCount.nodeId.toString(), { statusCode });
            await should(clientFile.size()).be.rejectedWith({ message: new RegExp(`Size.*${statusCode.name}`) });
            await should(clientFile.openCount()).be.rejectedWith({ message: new RegExp(`OpenCount.*${statusCode.name}`) });
        });
    }

    it("an Uncertain status is refused, also with a value", async () => {
        const { clientFile, setSize } = makeClientFile();
        setSize([0, CONTENT.length], StatusCodes.UncertainLastUsableValue);
        await should(clientFile.size()).be.rejectedWith({ message: /Size.*UncertainLastUsableValue/ });
    });

    it("a Good status that is not plain Good is accepted", async () => {
        const { answers, clientFile, file, setSize } = makeClientFile();
        setSize([0, CONTENT.length], StatusCodes.GoodNonCriticalTimeout);
        answers.set(file.openCount.nodeId.toString(), {
            statusCode: StatusCodes.GoodNonCriticalTimeout,
            value: { dataType: DataType.UInt16, value: 0 }
        });
        should(await clientFile.size()).eql([0, CONTENT.length]);
        should(await clientFile.openCount()).eql(0);
        should(await text(readFile(clientFile))).eql(CONTENT);
    });

    it("readFile completes a file when the server sends less than asked", async () => {
        const { clientFile, lengths } = makeClientFile({ maxChunkSize: 4 });
        should(await text(readFile(clientFile))).eql(CONTENT);
        // no Read after the last byte
        should(lengths).eql([10, 6, 2]);
    });

    it("readFile refuses a file that gets shorter during the read", async () => {
        const { clientFile, filename, hooks, openCount } = makeClientFile();
        hooks.beforeRead = (index) => index === 1 && fs.truncateSync(filename, 6);
        await should(readFile(clientFile, { chunkSize: 4 })).be.rejectedWith({ message: /6 bytes.*Size is 10/ });
        should(openCount()).eql(0);
        // the next read sees the new Size
        hooks.beforeRead = undefined;
        should(await text(readFile(clientFile))).eql("012345");
    });

    it("readFile refuses a file when the server sends nothing at all", async () => {
        const { clientFile, setSize } = makeClientFile({ content: "" });
        setSize([0, 10]);
        await should(readFile(clientFile)).be.rejectedWith({ message: /0 bytes.*Size is 10/ });
    });

    it("readFile takes a null ByteString for the end of the file", async () => {
        const { clientFile, hooks, setSize } = makeClientFile();
        hooks.nullWhenEmpty = true;
        setSize([0, 12]);
        await should(readFile(clientFile)).be.rejectedWith({ message: /10 bytes.*Size is 12/ });

        const empty = makeClientFile({ content: "" });
        empty.hooks.nullWhenEmpty = true;
        should(await text(readFile(empty.clientFile))).eql("");
    });

    it("readFile gives an empty Buffer for an empty file", async () => {
        const { clientFile, lengths } = makeClientFile({ content: "" });
        should(await text(readFile(clientFile))).eql("");
        should(lengths.length).eql(1);
    });

    it("readFile reads to the end when Size is 0 and the file has content", async () => {
        const { clientFile, lengths, setSize } = makeClientFile();
        setSize([0, 0]);
        should(await text(readFile(clientFile, { chunkSize: 4 }))).eql(CONTENT);
        should(lengths).eql([4, 4, 4, 4]);
    });

    it("readFile returns the bytes of Size when the file gets longer during the read", async () => {
        const { clientFile, filename, hooks } = makeClientFile();
        hooks.beforeRead = (index) => index === 1 && fs.appendFileSync(filename, "-MORE");
        should(await text(readFile(clientFile, { chunkSize: 4 }))).eql(CONTENT);
    });

    // the server fixes the length that a handle can read at Open, but Size follows the file
    it("readFile accepts a file that gets longer between Open and the read of Size", async () => {
        const { clientFile, filename, hooks } = makeClientFile();
        hooks.afterOpen = () => fs.appendFileSync(filename, "-MORE");
        should(await text(readFile(clientFile))).eql(CONTENT);
    });

    for (const before of ["", "012"]) {
        it(`readFile refuses a file that Open makes and that gets shorter, Size before Open = ${before.length}`, async () => {
            const { clientFile, filename, hooks, setSize, answers, file } = makeClientFile();
            setSize([0, before.length]);
            hooks.afterOpen = () => answers.delete(file.size.nodeId.toString());
            hooks.beforeRead = (index) => index === 1 && fs.truncateSync(filename, 6);
            await should(readFile(clientFile, { chunkSize: 4 })).be.rejectedWith({ message: /6 bytes.*Size is 10/ });
        });
    }

    it("readFile reports an error of the initialization of a derived class", async () => {
        class DerivedFile extends ClientFile {
            protected async extractMethodsIds(): Promise<void> {
                await super.extractMethodsIds();
                throw new Error("a mandatory method is missing");
            }
        }
        const { clientFile } = makeClientFile();
        const derived = new DerivedFile(clientFile.session, clientFile.nodeId);
        await should(readFile(derived)).be.rejectedWith({ message: /a mandatory method is missing/ });
    });

    it("readFile does not need Size before Open", async () => {
        const { answers, clientFile, file, hooks } = makeClientFile();
        const key = file.size.nodeId.toString();
        answers.set(key, { statusCode: StatusCodes.BadDataUnavailable });
        hooks.afterOpen = () => answers.delete(key);
        should(await text(readFile(clientFile))).eql(CONTENT);
    });

    it("readFile keeps the first error when Close also fails", async () => {
        const { clientFile, hooks, setSize } = makeClientFile();
        setSize([0, 12]);
        hooks.refuseClose = true;
        await should(readFile(clientFile)).be.rejectedWith({ message: /10 bytes.*Size is 12/ });
    });

    it("readFile fails when only Close fails", async () => {
        const { clientFile, hooks } = makeClientFile();
        hooks.refuseClose = true;
        await should(readFile(clientFile)).be.rejectedWith({ message: /cannot close file/ });
    });

    it("readFile stops when Size is 0 and the file has no end", async () => {
        const { clientFile, setSize } = makeClientFile();
        setSize([0, 0]);
        const block = Buffer.alloc(BinaryStream.maxByteStringLength);
        Object.defineProperty(clientFile, "read", { value: async () => block });
        await should(readFile(clientFile)).be.rejectedWith({ message: /Size is 0.*more than/ });
    });

    for (const [size, expected] of [
        [null, CONTENT],
        [BigInt(CONTENT.length), CONTENT],
        [undefined, null],
        [-1, null]
    ] as [unknown, string | null][]) {
        it(`readFile with another IClientFile whose size() gives ${size}`, async () => {
            const { clientFile } = makeClientFile();
            Object.defineProperty(clientFile, "size", { value: async () => size });
            if (expected === null) {
                await should(readFile(clientFile)).be.rejectedWith({ message: /invalid Size/ });
            } else {
                should(await text(readFile(clientFile))).eql(expected);
            }
        });
    }

    for (const [size, asText] of [
        [[0, 0x80000000], "2147483648"],
        [[1, 5], "4294967301"],
        [[0x80000000, 0], "92233720368547"]
    ] as [UInt64, string][]) {
        it(`readFile does not cut a Size above the Int32 limit: ${asText}`, async () => {
            const { clientFile, lengths, setSize } = makeClientFile();
            setSize(size);
            await should(readFile(clientFile)).be.rejectedWith({ message: new RegExp(`10 bytes.*Size is ${asText}`) });
            for (const length of lengths) should(length).be.within(1, 0x7fffffff);
        });
    }

    for (const size of [
        [0, 0],
        [1, 0]
    ] as UInt64[]) {
        it(`readFile asks for no more than it can decode, Size = ${size}`, async () => {
            const { answers, clientFile, lengths, setSize } = makeClientFile();
            answers.set(`ns=0;i=${VariableIds.Server_ServerCapabilities_MaxByteStringLength}`, {
                statusCode: StatusCodes.Good,
                value: { dataType: DataType.UInt32, value: 0xffffffff }
            });
            setSize(size);
            await readFile(clientFile).catch(() => undefined);
            should(lengths[0]).eql(BinaryStream.maxByteStringLength);
        });
    }

    it("the operations on an open file do not need Size", async () => {
        const { answers, clientFile, file } = makeClientFile();
        answers.set(file.size.nodeId.toString(), { statusCode: StatusCodes.BadUserAccessDenied });
        await clientFile.open(OpenFileMode.Read);
        should(await text(clientFile.read(100))).eql(CONTENT);
        await clientFile.close();
    });
});
