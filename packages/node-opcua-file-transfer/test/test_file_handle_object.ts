import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    AddressSpace,
    type IServerBase,
    type ISessionBase,
    makeRoles,
    PseudoSession,
    SessionContext,
    type UAFile,
    WellKnownRoles
} from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { MockContinuationPointManager } from "node-opcua-address-space/testHelpers.js";
import { coerceNodeId } from "node-opcua-basic-types";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { nodesets } from "node-opcua-nodesets";
import { StatusCodes } from "node-opcua-status-code";
import { UserNameIdentityToken } from "node-opcua-types";
import { DataType, VariantArrayType } from "node-opcua-variant";
import should from "should";
import { ClientFile, type FileOptions, installFileType, OpenFileMode } from "../dist/index.js";

describe("FileType: a file handle belongs to the file object that opened it", () => {
    let addressSpace: AddressSpace;
    let tempFolder: string;
    let nextId = 1;

    before(async () => {
        addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard]);
        addressSpace.registerNamespace("Own");
        tempFolder = fs.mkdtempSync(path.join(os.tmpdir(), "file-handle-object-"));
    });
    after(() => {
        addressSpace.dispose();
        fs.rmSync(tempFolder, { recursive: true, force: true });
    });

    function makeFile(content: string, options?: Partial<FileOptions>): { file: UAFile; filename: string } {
        const id = nextId++;
        const filename = path.join(tempFolder, `file${id}.txt`);
        fs.writeFileSync(filename, content);
        const file = addressSpace.findObjectType("FileType")!.instantiate({
            browseName: `HandleFile${id}`,
            organizedBy: addressSpace.rootFolder.objects.server
        }) as UAFile;
        installFileType(file, { filename, ...options });
        return { file, filename };
    }

    function makeSession(): PseudoSession {
        const sessionId = coerceNodeId(nextId++);
        const server: IServerBase = {
            userManager: {
                getUserRoles: () => makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Operator])
            }
        };
        const sessionBase: ISessionBase = {
            userIdentityToken: new UserNameIdentityToken({ userName: "operator" }),
            getSessionId: () => sessionId,
            continuationPointManager: new MockContinuationPointManager(),
            registerSessionShutdownTask: () => {}
        };
        return new PseudoSession(addressSpace, new SessionContext({ server, session: sessionBase }));
    }

    type Method = "read" | "write" | "setPosition" | "getPosition" | "close";

    async function callMethod(session: PseudoSession, file: UAFile, method: Method, handle: number) {
        const inputArguments: { dataType: DataType; value: unknown; arrayType?: VariantArrayType }[] = [
            { dataType: DataType.UInt32, value: handle }
        ];
        if (method === "read") {
            inputArguments.push({ dataType: DataType.Int32, value: 100 });
        } else if (method === "write") {
            inputArguments.push({ dataType: DataType.ByteString, value: Buffer.from("XY") });
        } else if (method === "setPosition") {
            inputArguments.push({ dataType: DataType.UInt64, arrayType: VariantArrayType.Scalar, value: [0, 1] });
        }
        // biome-ignore lint/suspicious/noExplicitAny: the helper builds the arguments by method
        return await session.call({ objectId: file.nodeId, methodId: file[method].nodeId, inputArguments: inputArguments as any });
    }

    const methods: Method[] = ["read", "write", "setPosition", "getPosition", "close"];

    for (const method of methods) {
        it(`${method} on another file object of the same session fails, and the handle stays valid on its own object`, async () => {
            const a = makeFile("AAAA");
            const b = makeFile("BBBB");
            const session = makeSession();
            const clientA = new ClientFile(session, a.file.nodeId);
            const handle = await clientA.open(OpenFileMode.ReadWrite);

            const unknown = await callMethod(session, b.file, method, 0x7fffff);
            should(unknown.statusCode.isGood()).eql(false);

            const result = await callMethod(session, b.file, method, handle);
            should(result.statusCode).eql(unknown.statusCode);

            should(fs.readFileSync(a.filename, "utf8")).eql("AAAA");
            should(fs.readFileSync(b.filename, "utf8")).eql("BBBB");

            // the handle is still valid on its own object
            await clientA.setPosition(0);
            should((await clientA.read(4)).toString()).eql("AAAA");
            await clientA.close();
        });
    }

    it("the maxSize of the opened file applies, whatever file object the call names", async () => {
        const a = makeFile("AAAA", { maxSize: 4 });
        const b = makeFile("BBBB", { maxSize: 1000 });
        const session = makeSession();
        const clientA = new ClientFile(session, a.file.nodeId);
        const handle = await clientA.open(OpenFileMode.ReadWriteAppend);

        const result = await callMethod(session, b.file, "write", handle);
        should(result.statusCode).not.eql(StatusCodes.Good);
        should(fs.readFileSync(b.filename, "utf8")).eql("BBBB");

        await clientA.write(Buffer.from("X")).then(
            () => should.fail(undefined, undefined, "write past maxSize must fail"),
            (err: Error) => should(err.message).match(/BadOutOfRange/)
        );
        should(fs.readFileSync(a.filename, "utf8")).eql("AAAA");
        await clientA.close();
    });

    it("open, read, write, setPosition, getPosition and close work on the file that opened the handle", async () => {
        const a = makeFile("0123456789");
        const session = makeSession();
        const client = new ClientFile(session, a.file.nodeId);
        await client.open(OpenFileMode.ReadWrite);
        should((await client.read(4)).toString()).eql("0123");
        should(await client.getPosition()).eql([0, 4]);
        await client.setPosition(0);
        await client.write(Buffer.from("AB"));
        await client.setPosition(0);
        should((await client.read(10)).toString()).eql("AB23456789");
        await client.close();
        should(fs.readFileSync(a.filename, "utf8")).eql("AB23456789");
        should(await client.openCount()).eql(0);
    });

    it("two handles on two files can be open at the same time", async () => {
        const a = makeFile("AAAA");
        const b = makeFile("BBBB");
        const session = makeSession();
        const clientA = new ClientFile(session, a.file.nodeId);
        const clientB = new ClientFile(session, b.file.nodeId);
        const handleA = await clientA.open(OpenFileMode.Read);
        const handleB = await clientB.open(OpenFileMode.Read);
        should(handleA).not.eql(handleB);
        should((await clientB.read(4)).toString()).eql("BBBB");
        should((await clientA.read(4)).toString()).eql("AAAA");
        await clientA.close();
        should((await clientB.getPosition())[1]).eql(4);
        await clientB.close();
    });

    it("a handle of another session is refused", async () => {
        const a = makeFile("AAAA");
        const owner = makeSession();
        const other = makeSession();
        const clientA = new ClientFile(owner, a.file.nodeId);
        const handle = await clientA.open(OpenFileMode.Read);

        const unknown = await callMethod(other, a.file, "read", 0x7fffff);
        const result = await callMethod(other, a.file, "read", handle);
        should(result.statusCode).eql(unknown.statusCode);
        should(result.statusCode.isGood()).eql(false);

        should((await clientA.read(4)).toString()).eql("AAAA");
        await clientA.close();
    });
});
