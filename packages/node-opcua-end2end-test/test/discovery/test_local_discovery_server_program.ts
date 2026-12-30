import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { MessageSecurityMode, OPCUACertificateManager, OPCUAClient, SecurityPolicy } from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { packagePath } from "node-opcua-test-helpers";
import "should";
import { scratch } from "../../test_helpers/paths.js";

const port = 5907;
const endpointUrl = `opc.tcp://localhost:${port}`;
const program = packagePath("node-opcua-local-discovery-server", "bin", "local-discovery-server.mjs");

describe("the options of the local discovery server program", function (this: Mocha.Suite) {
    this.timeout(120 * 1000);

    const tmpFolder = scratch("tmp_local_discovery_server_program");
    let clientCertificateManager: OPCUACertificateManager;
    let lds: ChildProcess | undefined;
    let output = "";

    before(async () => {
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        fs.mkdirSync(tmpFolder, { recursive: true });
        clientCertificateManager = new OPCUACertificateManager({
            rootFolder: path.join(tmpFolder, "client-pki"),
            automaticallyAcceptUnknownCertificate: true
        });
        clientCertificateManager.referenceCounter++;
        await clientCertificateManager.initialize();
    });
    after(async () => {
        clientCertificateManager.referenceCounter--;
        await clientCertificateManager.dispose();
    });
    afterEach(async () => {
        const child = lds;
        lds = undefined;
        if (child && child.exitCode === null && child.signalCode === null) {
            const exited = once(child, "exit");
            child.kill("SIGKILL");
            await exited;
        }
    });

    /** Start the program with a configuration folder of its own. */
    async function startProgram(name: string, ...args: string[]): Promise<void> {
        const home = path.join(tmpFolder, name);
        fs.mkdirSync(home, { recursive: true });
        const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home };
        env.XDG_CONFIG_HOME = path.join(home, "config");
        // the parallel runner sets this variable for the servers of its own process; the program watches its folders by default
        delete env.OPCUA_PKI_DISABLE_FILE_WATCHERS;
        output = "";
        const child = spawn(process.execPath, [program, "--port", String(port), "--hostname", "localhost", ...args], { env });
        lds = child;
        await new Promise<void>((resolve, reject) => {
            const onData = (data: Buffer) => {
                output += data.toString();
                if (/trusted {2}Folder .*\n/.test(output)) resolve();
                if (output.includes("cannot start LDS")) reject(new Error(`the program did not start:\n${output}`));
            };
            child.stdout.on("data", onData);
            child.stderr.on("data", onData);
            child.once("error", reject);
            child.once("exit", (code) => reject(new Error(`the program stopped with code ${code}:\n${output}`)));
        });
    }

    const folder = (name: "trusted" | "rejected") => {
        const match = new RegExp(`^${name} +Folder +(.*?)\\s*$`, "m").exec(output);
        if (!match) throw new Error(`no ${name} folder in the output:\n${output}`);
        return match[1];
    };
    const certificatesIn = (dir: string) => fs.readdirSync(dir).filter((f) => /\.(pem|der)$/.test(f));

    /** Open and close a secured channel, as a server does to register. */
    async function openSecuredChannel(): Promise<"Good" | "refused"> {
        const client = OPCUAClient.create({
            clientCertificateManager,
            endpointMustExist: false,
            securityMode: MessageSecurityMode.SignAndEncrypt,
            securityPolicy: SecurityPolicy.Basic256Sha256,
            connectionStrategy: { maxRetry: 0, initialDelay: 100, maxDelay: 200 }
        });
        try {
            await client.connect(endpointUrl);
            return "Good";
        } catch {
            return "refused";
        } finally {
            await client.disconnect();
        }
    }

    for (const args of [[], ["--tolerant", "false"], ["-t", "0"]]) {
        it(`LDP-1 with the arguments [${args.join(" ")}], a new certificate goes to the rejected folder`, async () => {
            await startProgram(`home-1-${args.join("") || "default"}`, ...args);
            (await openSecuredChannel()).should.eql("refused");
            certificatesIn(folder("rejected")).length.should.eql(1);
            certificatesIn(folder("trusted")).length.should.eql(0);
        });
    }

    it("LDP-2 a certificate that the operator moves to the trusted folder is accepted, with no restart", async () => {
        await startProgram("home-2");
        (await openSecuredChannel()).should.eql("refused");

        const [file] = certificatesIn(folder("rejected"));
        fs.renameSync(path.join(folder("rejected"), file), path.join(folder("trusted"), file));

        // the program sees the new file after a short time
        let result = "";
        const end = Date.now() + 30_000;
        while (result !== "Good" && Date.now() < end) {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            result = await openSecuredChannel();
            // a refusal moves the file back when the program did not see it yet
            const back = path.join(folder("rejected"), file);
            if (result !== "Good" && fs.existsSync(back)) fs.renameSync(back, path.join(folder("trusted"), file));
        }
        result.should.eql("Good");
    });

    for (const args of [["--tolerant"], ["--tolerant", "true"]]) {
        it(`LDP-3 with the arguments [${args.join(" ")}], a new certificate is accepted`, async () => {
            await startProgram(`home-3-${args.join("")}`, ...args);
            (await openSecuredChannel()).should.eql("Good");
            certificatesIn(folder("trusted")).length.should.eql(1);
        });
    }

    it("LDP-4 a value that is not true or false stops the program", async () => {
        for (const args of [["--tolerant", "no"], ["--tolerant="], ["--force", "off"]]) {
            await startProgram("home-5", ...args).should.be.rejectedWith(/stopped with code 1:[\s\S]*takes true or false/);
        }
        await startProgram("home-5", "--tolerant", "FALSE");
        output.should.match(/automatically accept unknown certificate false/);
    });

    it("LDP-5 --force makes a new certificate for the program, and the default keeps it", async () => {
        const ownCertificate = () =>
            fs.readFileSync(path.join(folder("rejected"), "../local_discovery_server_certificate.pem"), "utf8");
        const stop = async () => {
            const child = lds as ChildProcess;
            const exited = once(child, "exit");
            child.kill("SIGKILL");
            await exited;
        };
        await startProgram("home-4");
        const first = ownCertificate();
        await stop();

        await startProgram("home-4");
        ownCertificate().should.eql(first);
        await stop();

        await startProgram("home-4", "--force");
        ownCertificate().should.not.eql(first);
    });
});
