const path = require("path");
const fs = require("fs");
// .default: chalk 6 is ESM-only, so require() hands back the module namespace
// object rather than the instance, and every chalk.<style>() would be undefined.
const chalk = require("chalk").default;
const { OPCUAServer, nodesets, Variant, DataType, MessageSecurityMode } = require("node-opcua");
const commandLineArgs = require("command-line-args");

Error.stackTraceLimit = Infinity;

// partial: this helper is spawned with extra flags it does not own
const argv = commandLineArgs([{ name: "port", alias: "p", type: String }], { partial: true });

const packageFolder = path.join(__dirname, "../");

const doDebug = process.env.doDebug;
const port = parseInt(argv.port) || 26555;

(async () => {
    try {
        const server_options = {
            port,
            nodeset_filename: [nodesets.standard, path.join(packageFolder, "modeling/my_data_type.xml")]
        };
        if (!fs.existsSync(server_options.nodeset_filename[0])) {
            throw new Error(" cannot find standard nodeset");
        }
        if (!fs.existsSync(server_options.nodeset_filename[1])) {
            throw new Error(" cannot find custom nodeset");
        }
        process.title = "Node OPCUA Server on port : " + server_options.port;

        const server = new OPCUAServer(server_options);

        console.log("   Server with custom modeling ");
        console.log(chalk.yellow("  server PID          :"), process.pid);

        await server.initialize();

        const addressSpace = server.engine.addressSpace;

        const rootFolder = addressSpace.findNode("RootFolder");

        const namespace = addressSpace.getOwnNamespace();

        const myDevices = namespace.addFolder(rootFolder.objects, { browseName: "MyDevices" });

        let value = 1000;
        const variable0 = namespace.addVariable({
            organizedBy: myDevices,
            browseName: "Counter",
            nodeId: "ns=1;s=MyCounter",
            dataType: "Int32",
            // the tests write a caller-supplied SourceTimestamp to this variable (OPC 10000-3)
            accessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
            userAccessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
            value: new Variant({ dataType: DataType.Int32, value })
        });
        const timerId = setInterval(() => {
            value = (value + 1) % 100000;
            variable0.setValueFromSource({ dataType: DataType.Int32, value })
        }, 100);
        addressSpace.registerShutdownTask(() => clearInterval(timerId));

        await server.start();
        const endpointUrl = server.getEndpointUrl();

        console.log(chalk.yellow("  server on port      :"), chalk.cyan(server.endpoints[0].port.toString()));
        console.log(chalk.yellow("  endpointUrl         :"), chalk.cyan(endpointUrl));
        console.log(chalk.yellow("\n  server now waiting for connections. CTRL+C to stop"));

        // Inactivity watchdog: auto-shutdown if no OPC UA activity for 30s
        const inactivityTimeout = 30000;
        let watchdog = setTimeout(onInactivityTimeout, inactivityTimeout);
        server.on("response", () => {
            clearTimeout(watchdog);
            watchdog = setTimeout(onInactivityTimeout, inactivityTimeout);
        });
        function onInactivityTimeout() {
            console.log(chalk.yellow("  server shutting down due to inactivity"));
            server.shutdown(500).then(() => process.exit(0));
        }

        if (doDebug) {
            for (const e of server.endpoints) {
                for (const ed of e.endpointDescriptions()) {
                    console.log(ed.endpointUrl, MessageSecurityMode[ed.securityMode], ed.securityPolicyUri);
                }
            }
        }
        async function gracefulShutdown() {
            clearTimeout(watchdog);
            await server.shutdown(1000);
            console.log(chalk.red.bold(" shutting down completed "));
            process.exit(1);
        }
        process.once("SIGINT", gracefulShutdown);
        process.once("SIGTERM", gracefulShutdown);
    } catch (err) {
        console.log(chalk.red(err.message));
        process.exit(3);
    }
})();
