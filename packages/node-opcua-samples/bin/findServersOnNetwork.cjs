const opcua = require("node-opcua");


const commandLineArgs = require("command-line-args");

const argv = commandLineArgs([
    { name: "capabilities", alias: "c", type: String, defaultValue: "DA" },
    { name: "discoveryServerURI", alias: "d", type: String, defaultValue: "opc.tcp://localhost:4840" }
]);

const discovery_server_endpointUrl = argv.discoveryServerURI || "opc.tcp://localhost:4840";

// --capabilities takes a comma-separated list, for example "DA,HD". An empty value finds all the servers.
const serverCapabilityFilter = (argv.capabilities || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

async function main() {
    const client = opcua.OPCUAClient.create({ connectionStrategy: { maxRetry: 3 } });
    try {
        await client.connect(discovery_server_endpointUrl);
        const servers = await client.findServersOnNetwork({ serverCapabilityFilter });
        for (const s of servers) {
            console.log(s.toString());
        }
    } catch (err) {
        console.log("Error : ", err.message);
    } finally {
        await client.disconnect();
    }
}
main();
