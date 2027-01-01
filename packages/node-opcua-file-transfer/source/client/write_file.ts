import fs from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { BinaryStream } from "node-opcua-binary-stream";
import { checkDebugFlag, make_debugLog } from "node-opcua-debug";
import { type IClientFile, OpenFileMode } from "./client_file.js";
import { getTransportMaxMessageSize, type ISessionWithTransportSettings } from "./get_transport_max_size.js";
import { readMaxByteStringLength } from "./read_max_byte_string_length.js";

const debugLog = make_debugLog("FileType");
// const errorLog = make_errorLog("FileType");
// const warningLog = make_warningLog("FileType");
const doDebug = checkDebugFlag("FileType");

/** what a Write request needs in a message besides the data */
const messageOverhead = 1000;

async function computeChunkSize(clientFile: IClientFile, requestedChunkSize?: number): Promise<number> {
    // 0 is "no limit" in OPC UA
    const wantedChunkSize =
        requestedChunkSize === undefined || requestedChunkSize === 0
            ? await readMaxByteStringLength(clientFile.session)
            : requestedChunkSize;
    const chunkSize = Math.min(wantedChunkSize, BinaryStream.maxByteStringLength);
    if (!Number.isInteger(chunkSize) || chunkSize < 1) {
        throw new Error(`invalid chunkSize: ${chunkSize}`);
    }
    const maxMessageSize = getTransportMaxMessageSize(clientFile.session as ISessionWithTransportSettings);
    // a very small value is not a real limit
    const room = maxMessageSize > 200 ? maxMessageSize - messageOverhead : Number.POSITIVE_INFINITY;
    if (room < 1) {
        throw new Error(`cannot write a file: the maxMessageSize of the connection is too small (${maxMessageSize} bytes)`);
    }
    return Math.min(chunkSize, room);
}

async function openLocalFile(filePath: string): Promise<fs.promises.FileHandle> {
    try {
        return await fs.promises.open(filePath, "r");
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            throw new Error(`File ${filePath} does not exist`, { cause: err });
        }
        throw err;
    }
}

async function writeContent(clientFile: IClientFile, readStream: fs.ReadStream): Promise<void> {
    await clientFile.setPosition(0);
    const outStream = new Writable({
        write(chunk, _encoding, callback) {
            doDebug && debugLog("writing chunk", chunk.length);
            clientFile
                .write(chunk)
                .then(() => callback())
                .catch((err) => callback(err));
        }
    });
    // note: pipeline requires NodeJS 15 or above
    await pipeline(readStream, outStream);
}

/**
 * Replace the content of a file with the content of a local file.
 *
 * - Without a chunkSize, or with 0, the chunk size comes from the limits of the server and of the connection.
 * - The chunk size and the local file are checked first: when one of them cannot be used, the function throws
 *   and the file on the server does not change.
 * - When the function throws after the file is open, the content on the server can be empty or not complete.
 */
export async function writeOPCUAFile(clientFile: IClientFile, filePath: string, { chunkSize }: { chunkSize?: number }) {
    const highWaterMark = await computeChunkSize(clientFile, chunkSize);

    // Open erases the file on the server: the local file must be readable before that
    const localFile = await openLocalFile(filePath);
    try {
        // a folder can be open, but not read
        if ((await localFile.stat()).isDirectory()) {
            throw new Error(`${filePath} is a folder, not a file`);
        }
        await clientFile.open(OpenFileMode.WriteEraseExisting);
        try {
            await writeContent(clientFile, localFile.createReadStream({ highWaterMark }));
        } catch (err) {
            /* c8 ignore next */
            doDebug && debugLog((err as Error).message);
            // the first error tells the cause
            await clientFile.close().catch(() => undefined);
            throw err;
        }
        doDebug && debugLog("closing the OPCUA File");
        await clientFile.close();
    } finally {
        // the end of the stream closes it too: a second close does nothing
        await localFile.close();
    }
}
