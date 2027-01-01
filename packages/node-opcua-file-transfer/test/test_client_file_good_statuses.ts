import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AddressSpace, PseudoSession, type UAFile } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { nodesets } from "node-opcua-nodesets";
import { StatusCode, StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";
import should from "should";
import { readMaxByteStringLength } from "../dist/client/read_max_byte_string_length.js";
import { ClientFile, installFileType, OpenFileMode, readFile, writeOPCUAFile } from "../dist/index.js";

const SEED = "SEED-CONTENT";

describe("ClientFile: the status codes that a server can answer", () => {
    let addressSpace: AddressSpace;
    let tempFolder: string;
    let nextId = 1;

    before(async () => {
        addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard]);
        addressSpace.registerNamespace("Own");
        tempFolder = fs.mkdtempSync(path.join(os.tmpdir(), "client-file-"));
    });
    after(() => {
        addressSpace.dispose();
        fs.rmSync(tempFolder, { recursive: true, force: true });
    });
    afterEach(() => {
        ClientFile.useGlobalMethod = false;
    });

    /**
     * a real file behind a session that runs each request, and then gives `statusCode` in place of Good:
     * the server did the work, as it does when it answers with another Good status.
     */
    function makeClientFile() {
        const id = nextId++;
        const filename = path.join(tempFolder, `file${id}.txt`);
        fs.writeFileSync(filename, SEED);
        const file = addressSpace.findObjectType("FileType")!.instantiate({
            browseName: `ClientFile${id}`,
            organizedBy: addressSpace.rootFolder.objects.server
        }) as UAFile;
        installFileType(file, { filename });

        const answer: { statusCode: StatusCode; outputArguments?: [] } = { statusCode: StatusCodes.Good };
        type Result = { statusCode: StatusCode; outputArguments?: unknown };
        const replaceStatus = (results: Result | Result[]) => {
            for (const result of Array.isArray(results) ? results : [results]) {
                should(result.statusCode.isGood()).eql(true, "the request itself must succeed");
                result.statusCode = answer.statusCode;
                if (answer.outputArguments) result.outputArguments = answer.outputArguments;
            }
        };
        const session = new PseudoSession(addressSpace);
        for (const name of ["call", "translateBrowsePath"] as const) {
            const original = (session[name] as (request: unknown) => Promise<never>).bind(session);
            Object.defineProperty(session, name, {
                configurable: true,
                value: async (request: unknown) => {
                    const results = await original(request);
                    replaceStatus(results);
                    return results;
                }
            });
        }
        return { answer, clientFile: new ClientFile(session, file.nodeId), filename };
    }

    for (const statusCode of [
        StatusCodes.GoodNonCriticalTimeout,
        StatusCodes.GoodCompletesAsynchronously,
        StatusCodes.GoodWithOverflowBit
    ]) {
        for (const useGlobalMethod of [false, true]) {
            it(`${statusCode.toString()}: each operation succeeds, useGlobalMethod = ${useGlobalMethod}`, async () => {
                const { answer, clientFile, filename } = makeClientFile();
                ClientFile.useGlobalMethod = useGlobalMethod;
                answer.statusCode = statusCode;

                should(await clientFile.open(OpenFileMode.ReadWrite)).be.above(0);
                await clientFile.setPosition(5);
                should(await clientFile.getPosition()).eql([0, 5]);
                should((await clientFile.read(7)).toString()).eql("CONTENT");
                await clientFile.write(Buffer.from("-MORE"));
                await clientFile.close();

                should(clientFile.fileHandle).eql(0);
                should(fs.readFileSync(filename, "utf8")).eql(`${SEED}-MORE`);
            });
        }
    }

    it("readFile and writeOPCUAFile accept a Good status that is not plain Good", async () => {
        const { answer, clientFile, filename } = makeClientFile();
        answer.statusCode = StatusCodes.GoodNonCriticalTimeout;
        should((await readFile(clientFile)).toString()).eql(SEED);

        const source = path.join(tempFolder, "source.txt");
        fs.writeFileSync(source, "NEW");
        await writeOPCUAFile(clientFile, source, {});
        should(fs.readFileSync(filename, "utf8")).eql("NEW");
    });

    // GoodCallAgain is Good, but it says that the operation is not finished
    for (const statusCode of [
        StatusCodes.GoodCallAgain,
        StatusCode.makeStatusCode(StatusCodes.GoodCallAgain, "Overflow | InfoTypeDataValue"),
        StatusCodes.Uncertain,
        StatusCodes.BadUnexpectedError
    ]) {
        it(`${statusCode.toString()}: each operation fails with the status`, async () => {
            const { answer, clientFile } = makeClientFile();
            const refused = { message: new RegExp(statusCode.name.replace(/#.*/, "")) };
            // the first open finds the Methods: the next one checks the answer of Open only
            await clientFile.open(OpenFileMode.Read);
            await clientFile.close();

            answer.statusCode = statusCode;
            await should(clientFile.open(OpenFileMode.ReadWrite)).be.rejectedWith(refused);
            should(clientFile.fileHandle).eql(0);

            answer.statusCode = StatusCodes.Good;
            await clientFile.open(OpenFileMode.ReadWrite);
            answer.statusCode = statusCode;
            await should(clientFile.setPosition(0)).be.rejectedWith(refused);
            await should(clientFile.getPosition()).be.rejectedWith(refused);
            await should(clientFile.read(1)).be.rejectedWith(refused);
            await should(clientFile.write(Buffer.from("x"))).be.rejectedWith(refused);
            await should(clientFile.close()).be.rejectedWith(refused);
        });
    }

    for (const statusCode of [StatusCodes.Uncertain, StatusCodes.BadUnexpectedError]) {
        it(`${statusCode.name}: a file whose Methods are not found is refused`, async () => {
            const { answer, clientFile } = makeClientFile();
            answer.statusCode = statusCode;
            await should(clientFile.open(OpenFileMode.Read)).be.rejectedWith(/does not expose mandatory Open Method/);
        });
    }

    for (const [useGlobalMethod, names] of [
        [false, ["Open", "Close", "SetPosition", "GetPosition", "Write", "Read", "OpenCount", "Size"]],
        [true, ["OpenCount", "Size"]]
    ] as const) {
        for (const [index, name] of names.entries()) {
            it(`a path to ${name} without a target is refused, useGlobalMethod = ${useGlobalMethod}`, async () => {
                const { clientFile } = makeClientFile();
                ClientFile.useGlobalMethod = useGlobalMethod;
                const session = clientFile.session;
                const original = session.translateBrowsePath.bind(session) as (paths: unknown) => Promise<{ targets: unknown }[]>;
                Object.defineProperty(session, "translateBrowsePath", {
                    value: async (paths: unknown) => {
                        const results = await original(paths);
                        results[index].targets = [];
                        return results;
                    }
                });
                await should(clientFile.open(OpenFileMode.Read)).be.rejectedWith(
                    new RegExp(`does not expose mandatory ${name} (Method|Property|Variable)`)
                );
            });
        }
    }

    it("a Good status without the result of the Method gives a clear error", async () => {
        const { answer, clientFile } = makeClientFile();
        await clientFile.open(OpenFileMode.Read);
        answer.statusCode = StatusCodes.GoodNoData;
        answer.outputArguments = [];
        await should(clientFile.getPosition()).be.rejectedWith(/invalid output/);
        await should(clientFile.read(1)).be.rejectedWith(/invalid output/);
        await clientFile.close();
        await should(clientFile.open(OpenFileMode.Read)).be.rejectedWith(/cannot open file statusCode = GoodNoData/);
        should(clientFile.fileHandle).eql(0);
    });

    it("the limit of the server is used when its status is Good, and not only plain Good", async () => {
        const answerWith = (statusCode: StatusCode, limit: number | null = 500) => {
            const session = new PseudoSession(addressSpace);
            const dataValue = new DataValue({
                statusCode,
                value: limit === null ? undefined : { dataType: DataType.UInt32, value: limit }
            });
            Object.defineProperty(session, "read", { value: async () => dataValue });
            return readMaxByteStringLength(session);
        };
        should(await answerWith(StatusCodes.Good)).eql(500);
        should(await answerWith(StatusCodes.GoodNonCriticalTimeout)).eql(500);
        should(await answerWith(StatusCodes.BadUnexpectedError)).eql(1024);
        // no value: the limit is not known
        should(await answerWith(StatusCodes.GoodNoData, null)).eql(1024);
        // 0: the server has no limit
        should(await answerWith(StatusCodes.GoodNonCriticalTimeout, 0)).eql(await answerWith(StatusCodes.Good, 0));
    });
});
