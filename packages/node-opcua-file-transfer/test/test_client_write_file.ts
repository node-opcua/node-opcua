import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AddressSpace, PseudoSession, type UAFile } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { nodesets } from "node-opcua-nodesets";
import should from "should";
import { ClientFile, installFileType, writeOPCUAFile } from "../dist/index.js";

const OLD_CONTENT = "the content before the write";
const NEW_CONTENT = "0123456789";

describe("writeOPCUAFile: nothing is lost without an error, and nothing stays open", () => {
    let addressSpace: AddressSpace;
    let tempFolder: string;
    let source: string;
    let nextId = 1;

    before(async () => {
        addressSpace = AddressSpace.create();
        await generateAddressSpace(addressSpace, [nodesets.standard]);
        addressSpace.registerNamespace("Own");
        tempFolder = fs.mkdtempSync(path.join(os.tmpdir(), "client-write-file-"));
        source = path.join(tempFolder, "source.txt");
        fs.writeFileSync(source, NEW_CONTENT);
    });
    after(() => {
        addressSpace.dispose();
        fs.rmSync(tempFolder, { recursive: true, force: true });
    });

    /** a real file, behind a session with the given maxMessageSize */
    function makeClientFile({ maxMessageSize = 0 }: { maxMessageSize?: number } = {}) {
        const id = nextId++;
        const filename = path.join(tempFolder, `file${id}.txt`);
        fs.writeFileSync(filename, OLD_CONTENT);
        const file = addressSpace.findObjectType("FileType")!.instantiate({
            browseName: `ClientFile${id}`,
            organizedBy: addressSpace.rootFolder.objects.server
        }) as UAFile;
        installFileType(file, { filename });

        const session = new PseudoSession(addressSpace);
        Object.assign(session, { getTransportSettings: () => ({ maxMessageSize }) });
        const clientFile = new ClientFile(session, file.nodeId);
        const openCount = () => file.openCount.readValue().value.value as number;
        const content = () => fs.readFileSync(filename, "utf8");
        return { clientFile, content, openCount };
    }

    it("a chunk size of 0 is the same as no chunk size", async () => {
        const { clientFile, content, openCount } = makeClientFile();
        await writeOPCUAFile(clientFile, source, { chunkSize: 0 });
        content().should.eql(NEW_CONTENT);
        openCount().should.eql(0);
    });

    for (const maxMessageSize of [500, 1000]) {
        it(`a maxMessageSize of ${maxMessageSize} leaves no room for data: the file is not touched`, async () => {
            const { clientFile, content, openCount } = makeClientFile({ maxMessageSize });
            await should(writeOPCUAFile(clientFile, source, {})).be.rejectedWith({
                message: new RegExp(`maxMessageSize.*${maxMessageSize}`)
            });
            content().should.eql(OLD_CONTENT);
            openCount().should.eql(0);
        });
    }

    it("a maxMessageSize just above the limit writes the complete file", async () => {
        const { clientFile, content } = makeClientFile({ maxMessageSize: 1003 });
        await writeOPCUAFile(clientFile, source, {});
        content().should.eql(NEW_CONTENT);
    });

    for (const chunkSize of [-1, 1.5, Number.NaN]) {
        it(`a chunk size of ${chunkSize} is refused, and the file is not touched`, async () => {
            const { clientFile, content, openCount } = makeClientFile();
            await should(writeOPCUAFile(clientFile, source, { chunkSize })).be.rejectedWith({
                message: new RegExp(`invalid chunkSize.*${chunkSize}`)
            });
            content().should.eql(OLD_CONTENT);
            openCount().should.eql(0);
        });
    }

    it("the file is closed when setPosition fails", async () => {
        const { clientFile, openCount } = makeClientFile();
        clientFile.setPosition = async () => {
            throw new Error("setPosition is refused");
        };
        await should(writeOPCUAFile(clientFile, source, {})).be.rejectedWith({ message: /setPosition is refused/ });
        openCount().should.eql(0);
    });

    it("the first error is kept when the close fails too", async () => {
        const { clientFile } = makeClientFile();
        const close = clientFile.close.bind(clientFile);
        clientFile.write = async () => {
            throw new Error("write is refused");
        };
        clientFile.close = async () => {
            await close();
            throw new Error("close is refused");
        };
        await should(writeOPCUAFile(clientFile, source, {})).be.rejectedWith({ message: /write is refused/ });
    });

    it("an error of the close after a good write is not hidden", async () => {
        const { clientFile } = makeClientFile();
        const close = clientFile.close.bind(clientFile);
        clientFile.close = async () => {
            await close();
            throw new Error("close is refused");
        };
        await should(writeOPCUAFile(clientFile, source, {})).be.rejectedWith({ message: /close is refused/ });
    });

    it("a source that does not exist is refused, and the file is not touched", async () => {
        const { clientFile, content, openCount } = makeClientFile();
        let isOpenCalled = false;
        clientFile.open = async () => {
            isOpenCalled = true;
            throw new Error("the file on the server must not be open");
        };
        const missing = path.join(tempFolder, "missing.txt");
        const err = await writeOPCUAFile(clientFile, missing, {}).then(
            () => undefined,
            (err: Error) => err
        );
        should(err?.message).eql(`File ${missing} does not exist`);
        should((err?.cause as NodeJS.ErrnoException)?.code).eql("ENOENT");
        isOpenCalled.should.eql(false);
        content().should.eql(OLD_CONTENT);
        openCount().should.eql(0);
    });

    it("a folder as the source is refused, and the file is not touched", async () => {
        const { clientFile, content, openCount } = makeClientFile();
        // Windows refuses to open a folder, with its own error
        await should(writeOPCUAFile(clientFile, tempFolder, {})).be.rejected();
        content().should.eql(OLD_CONTENT);
        openCount().should.eql(0);
    });

    /** a source of its own, for the tests that change it */
    function makeSource(content: string): string {
        const filename = path.join(tempFolder, `source${nextId++}.txt`);
        fs.writeFileSync(filename, content);
        return filename;
    }

    /** do something one time, when the file on the server is open and before the first byte is read */
    function afterOpen(clientFile: ClientFile, action: () => void) {
        const open = clientFile.open.bind(clientFile);
        clientFile.open = async (mode) => {
            const fileHandle = await open(mode);
            action();
            return fileHandle;
        };
    }

    for (const remaining of [0, 4]) {
        it(`a source cut to ${remaining} bytes before the first read gives an error`, async () => {
            const { clientFile, content, openCount } = makeClientFile();
            const cutSource = makeSource(NEW_CONTENT);
            afterOpen(clientFile, () => fs.truncateSync(cutSource, remaining));
            await should(writeOPCUAFile(clientFile, cutSource, {})).be.rejectedWith({
                message: `File ${cutSource} got shorter during the write: ${remaining} bytes sent, ${NEW_CONTENT.length} expected`
            });
            content().should.eql(NEW_CONTENT.slice(0, remaining));
            openCount().should.eql(0);
        });
    }

    it("a source cut between two chunks gives an error", async () => {
        const { clientFile, content, openCount } = makeClientFile();
        const cutSource = makeSource(NEW_CONTENT.repeat(100));
        const write = clientFile.write.bind(clientFile);
        clientFile.write = async (data) => {
            fs.truncateSync(cutSource, 10);
            await write(data);
        };
        await should(writeOPCUAFile(clientFile, cutSource, { chunkSize: 10 })).be.rejectedWith({
            message: /got shorter during the write: \d+ bytes sent, 1000 expected/
        });
        content().length.should.be.below(1000);
        openCount().should.eql(0);
    });

    it("a source that gets longer during the write gives no error", async () => {
        const { clientFile, content, openCount } = makeClientFile();
        const longerSource = makeSource(NEW_CONTENT);
        afterOpen(clientFile, () => fs.appendFileSync(longerSource, "more"));
        await writeOPCUAFile(clientFile, longerSource, {});
        content().should.eql(`${NEW_CONTENT}more`);
        openCount().should.eql(0);
    });

    it("an empty source gives an empty file, without an error", async () => {
        const { clientFile, content, openCount } = makeClientFile();
        await writeOPCUAFile(clientFile, makeSource(""), {});
        content().should.eql("");
        openCount().should.eql(0);
    });

    it("a chunk size without a limit writes the complete file", async () => {
        const { clientFile, content } = makeClientFile();
        await writeOPCUAFile(clientFile, source, { chunkSize: Number.POSITIVE_INFINITY });
        content().should.eql(NEW_CONTENT);
    });

    it("the source is not left open when the server refuses to open the file", async function (this: Mocha.Context) {
        // the folder of the open files of the process
        const folder = ["/proc/self/fd", "/dev/fd"].find((name) => fs.existsSync(name));
        if (!folder) this.skip();
        const { clientFile } = makeClientFile();
        clientFile.open = async () => {
            throw new Error("open is refused");
        };
        const before = fs.readdirSync(folder).length;
        for (let i = 0; i < 20; i++) {
            await should(writeOPCUAFile(clientFile, source, {})).be.rejectedWith({ message: /open is refused/ });
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        fs.readdirSync(folder).length.should.be.below(before + 10);
    });
});
