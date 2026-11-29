// A front-thread server as an application bundles it (see test_front_threads_one_file.ts).
//
// The engine starts each front thread and each session worker from the file that holds
// node-opcua-server: this file when all is bundled into one, the vendor file when node-opcua has a
// file of its own. Each thread also imports this file as the serverModule. So this file is loaded
// in every thread, and its application part runs in the main thread only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { DataType, FrontThreadEngine, OPCUACertificateManager, setNodesetsFolder } from "./front_threads_one_file_vendor.mjs";

/** the options of the server of a front; a session worker calls it too, for the monitored item hooks */
export default async function frontServerOptions(data, { front, sessionWorker }) {
    const thread = sessionWorker === undefined ? `${front}` : `sw${sessionWorker}`;
    const rootFolder = path.join(os.tmpdir(), "node-opcua-tmp", `front-threads-one-file-${data.port}-${thread}`);
    fs.mkdirSync(rootFolder, { recursive: true });
    const serverCertificateManager = new OPCUACertificateManager({ automaticallyAcceptUnknownCertificate: true, rootFolder });
    await serverCertificateManager.initialize();
    return { port: data.port, serverCertificateManager, allowAnonymous: true };
}

async function main() {
    const port = Number(process.env.FRONT_THREADS_PORT);
    // the NodeSet2 files are data: the application says where it put them
    setNodesetsFolder(process.env.FRONT_THREADS_NODESETS);

    const engine = await FrontThreadEngine.create({ applicationUri: "urn:front-threads-one-file" });
    const ns = engine.registerNamespace("urn:front-threads-one-file:plant");
    engine.addressSpace.addVariable({
        nodeId: `ns=${ns};s=Level`,
        browseName: "Level",
        organizedBy: engine.addressSpace.findNode("ns=0;i=85"),
        dataType: "Double",
        value: { dataType: DataType.Double, value: 3.5 }
    });
    // no workerScript and no sessionWorkerScript: the engine finds the code of the threads by itself.
    // The serverModule is this file, the one that node runs, whatever format the bundler wrote.
    const serverModule = pathToFileURL(process.argv[1]).href;
    await engine.start({ fronts: 1, ownPorts: true, serverModule, serverModuleData: { port } });
    process.stdout.write(`READY ns=${ns}\n`);

    // the test ends the application by closing its standard input
    process.stdin.resume();
    process.stdin.on("end", async () => {
        await engine.shutdown();
        process.exit(0);
    });
}

// FRONT_THREADS_NO_GUARD: an application that forgot the guard, to see that the engine says so
if (isMainThread || process.env.FRONT_THREADS_NO_GUARD) {
    main().catch((err) => {
        process.stderr.write(`${err?.stack ?? err}\n`);
        process.exit(1);
    });
}
