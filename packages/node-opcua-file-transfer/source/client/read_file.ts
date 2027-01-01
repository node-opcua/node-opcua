import { coerceUInt64toInt32 } from "node-opcua-basic-types";
import { BinaryStream } from "node-opcua-binary-stream";
import { type IClientFile, type IClientFilePriv, OpenFileMode } from "./client_file.js";
import { getTransportMaxMessageSize, type ISessionWithTransportSettings } from "./get_transport_max_size.js";
import { readMaxByteStringLength } from "./read_max_byte_string_length.js";

/** the most that is read from a file whose Size is 0: such a file can have no end */
const maxSizeWhenUnknown = 100_000_000;

async function readSize(clientFile: IClientFile): Promise<number> {
    const size = await clientFile.size();
    // coerceUInt64toInt32 gives the full value, also above the Int32 limit
    const fileSize = Number(coerceUInt64toInt32(size));
    if (!(fileSize >= 0)) {
        throw new Error(`invalid Size of the file: ${size}`);
    }
    return fileSize;
}

async function readContent(clientFile: IClientFile, maxBlockSize: number, sizeBeforeOpen: number): Promise<Buffer> {
    const fileSize = await readSize(clientFile);
    const chunks: Buffer[] = [];
    let received = 0;
    while (received < fileSize || fileSize === 0) {
        const length = fileSize === 0 ? maxBlockSize : Math.min(fileSize - received, maxBlockSize);
        const data = await clientFile.read(length);
        // some servers send a null ByteString for an empty one
        if (!data?.length) break;
        chunks.push(data);
        received += data.length;
        if (fileSize === 0 && received > maxSizeWhenUnknown) {
            throw new Error(`cannot read the file: its Size is 0, but the server sent more than ${maxSizeWhenUnknown} bytes`);
        }
    }
    // A server can fix at Open the length that a handle can read. When the file gets longer before the read
    // of Size, the end comes before Size, but all the bytes that the file had at Open are there.
    // A Size that is smaller now shows that the file was cut, and a Size of 0 before Open tells nothing.
    const gotLonger = async () =>
        sizeBeforeOpen > 0 && sizeBeforeOpen < fileSize && received >= sizeBeforeOpen && (await readSize(clientFile)) >= fileSize;
    if (received < fileSize && !(await gotLonger())) {
        throw new Error(`the file is not complete: the server sent ${received} bytes, but its Size is ${fileSize}`);
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

/**
 * Read the content of a file, from the start.
 *
 * - The server can send less than asked: the read continues until all the bytes of Size are there.
 * - An empty ByteString is the end of the file. When it comes before the bytes of Size, the function
 *   throws: the file got shorter during the read, or its Size is wrong, and the content is not complete.
 * - A Size of 0 can also be a Size that the server does not know: the read continues to the end of the file,
 *   and throws after 100 000 000 bytes.
 * - When the file gets longer during the read, the function can return only the first bytes, and does not throw.
 * - A Size that is always too small cannot be detected: the function returns as many bytes as Size gives.
 */
export async function readFile(clientFile: IClientFile, options?: { chunkSize?: number }): Promise<Buffer> {
    options = options || { chunkSize: await readMaxByteStringLength(clientFile.session) };
    let maxBlockSize = options.chunkSize || 1024;
    const transportMaxSize = getTransportMaxMessageSize(clientFile.session as ISessionWithTransportSettings);
    maxBlockSize = transportMaxSize > 0 ? Math.min(maxBlockSize, transportMaxSize) : maxBlockSize;
    // a longer ByteString cannot be decoded, and the length of a Read is an Int32
    maxBlockSize = Math.min(maxBlockSize, BinaryStream.maxByteStringLength);

    // an error of the initialization must not be hidden
    await (clientFile as Partial<IClientFilePriv>).ensureInitialized?.();
    // a server can have no Size before Open, for example when Open makes the content
    const sizeBeforeOpen = await readSize(clientFile).catch(() => Number.POSITIVE_INFINITY);

    await clientFile.open(OpenFileMode.Read);
    let content: Buffer;
    try {
        content = await readContent(clientFile, maxBlockSize, sizeBeforeOpen);
    } catch (err) {
        // the first error tells the cause
        await clientFile.close().catch(() => undefined);
        throw err;
    }
    await clientFile.close();
    return content;
}

export async function readOPCUAFile(clientFile: IClientFile): Promise<Buffer> {
    return await readFile(clientFile);
}
