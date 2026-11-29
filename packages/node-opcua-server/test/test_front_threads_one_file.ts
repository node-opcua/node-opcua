import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build, type Format } from "esbuild";
import { OPCUAClient } from "node-opcua-client";
import { AttributeIds } from "node-opcua-data-model";
import { nodesets } from "node-opcua-nodesets";
import should from "should";

// A front-thread server bundled as an application ships it, and run from a folder that holds the
// bundle and nothing else: no node_modules, no front_worker.js, no session_worker.js, no package.json.
// This is about the threads of the engine, so the servers here are real ones, on ports of their own.

const fixtures = path.join(import.meta.dirname, "fixtures");
const application = path.join(fixtures, "front_threads_one_file_app.mjs");
const vendor = path.join(fixtures, "front_threads_one_file_vendor.mjs");
const nodesetsFolder = path.dirname(nodesets.standard);

// what a bundler needs to write node-opcua into one file
const common = {
    bundle: true,
    platform: "node" as const,
    logLevel: "silent" as const,
    // an optional lock provider that node-opcua loads when it is asked for, and it is not here
    external: ["proper-lockfile"]
};
// the dependencies written as CommonJS call `require`, which an ES module does not have
const requireInEsm = {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);'
};

interface Running {
    child: ChildProcessWithoutNullStreams;
    namespace: number;
    output: () => string;
    exited: Promise<number | null>;
}

/** start the bundle with node, in its own folder, and wait until it says that its fronts listen */
async function run(file: string, port: number, env: Record<string, string> = {}): Promise<Running> {
    const child = spawn(process.execPath, [path.basename(file)], {
        cwd: path.dirname(file),
        env: { ...process.env, FRONT_THREADS_PORT: `${port}`, FRONT_THREADS_NODESETS: nodesetsFolder, ...env }
    });
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => {
        text += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
        text += chunk.toString();
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    const namespace = await new Promise<number>((resolve) => {
        const look = (): void => {
            const ready = /READY ns=(\d+)/.exec(text);
            if (ready) resolve(Number(ready[1]));
        };
        child.stdout.on("data", look);
        // an application that stops before it is ready: the caller reads the output
        void exited.then(() => resolve(-1));
    });
    return { child, namespace, output: () => text, exited };
}

async function readLevel(port: number, namespace: number): Promise<unknown> {
    const client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 0 } });
    await client.connect(`opc.tcp://localhost:${port}`);
    try {
        const session = await client.createSession();
        const dataValue = await session.read({ nodeId: `ns=${namespace};s=Level`, attributeId: AttributeIds.Value });
        await session.close();
        return dataValue.value.value;
    } finally {
        await client.disconnect();
    }
}

describe("a front-thread server bundled by an application", function () {
    this.timeout(120_000);

    let folder: string;
    let running: Running | undefined;

    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), "front-threads-bundle-"));
    });
    afterEach(async () => {
        if (running && running.child.exitCode === null) {
            running.child.kill();
            await running.exited;
        }
        running = undefined;
        fs.rmSync(folder, { recursive: true, force: true });
    });

    /** the application answers a client, then stops when asked: its threads started from the bundle */
    async function serves(file: string, port: number): Promise<void> {
        should(fs.readdirSync(folder).filter((name) => /worker|package[.]json|node_modules/.test(name))).eql([]);
        running = await run(file, port);
        should(running.namespace).be.greaterThan(0, running.output());
        should(await readLevel(port, running.namespace)).eql(3.5);
        running.child.stdin.end();
        should(await running.exited).eql(0, running.output());
    }

    for (const [format, name, port] of [
        ["esm", "app.mjs", 5894],
        ["cjs", "app.cjs", 5895]
    ] as [Format, string, number][]) {
        it(`one file, written as ${format}: the threads start from that file`, async () => {
            const outfile = path.join(folder, name);
            await build({ ...common, entryPoints: [application], format, outfile, banner: format === "esm" ? requireInEsm : {} });
            should(fs.readdirSync(folder)).eql([name]);
            await serves(outfile, port);
        });
    }

    it("node-opcua in a vendor file of its own: the threads start from the vendor file", async () => {
        const vendorName = path.basename(vendor);
        await build({
            ...common,
            entryPoints: [vendor],
            format: "esm",
            outfile: path.join(folder, vendorName),
            banner: requireInEsm
        });
        const outfile = path.join(folder, "app.mjs");
        await build({ ...common, entryPoints: [application], format: "esm", outfile, external: [`./${vendorName}`] });
        should(fs.readdirSync(folder).sort()).eql(["app.mjs", vendorName]);
        // the file of the application holds no node-opcua: a few lines, where the vendor file has megabytes
        should(fs.statSync(outfile).size).be.lessThan(20_000);
        await serves(outfile, 5896);
    });

    it("an application that starts its engine in every thread is told to guard its start-up code", async () => {
        const outfile = path.join(folder, "app.mjs");
        await build({ ...common, entryPoints: [application], format: "esm", outfile, banner: requireInEsm });
        running = await run(outfile, 5897, { FRONT_THREADS_NO_GUARD: "1" });
        should(running.namespace).eql(-1);
        should(await running.exited).eql(1);
        should(running.output()).match(/thread of the engine, it cannot hold an engine/);
        should(running.output()).match(/isMainThread/);
    });
});
