import os from "node:os";
import { assert } from "node-opcua-assert";
import "should";
import chalk from "chalk";
import {
    type BaseNode,
    type CallbackT,
    DataType,
    DataValue,
    type DataValueOptions,
    type INamespaceDataAccess,
    is_valid_endpointUrl,
    makeApplicationUrn,
    makeRoles,
    nodesets,
    OPCUAServer,
    type OPCUAServerOptions,
    StatusCodes,
    standardUnits,
    type UAVariable,
    Variant
} from "node-opcua";
import { build_address_space_for_conformance_testing } from "node-opcua-address-space-for-conformance-testing";
import { checkDebugFlag, make_debugLog } from "node-opcua-debug";
import { prepareFQDN } from "node-opcua-hostname";
import { createServerCertificateManager } from "./createServerCertificateManager.js";

const _doDebug = checkDebugFlag("build_server_with_temperature_device");
const debugLog = make_debugLog("build_server_with_temperature_device");

/**
 * add a fake analog data item for testing
 * @method addTestUAAnalogItem
 *
 * @param parentNode
 */
function addTestUAAnalogItem(parentNode: BaseNode) {
    const addressSpace = parentNode.addressSpace;
    const namespace = addressSpace.getOwnNamespace() as unknown as INamespaceDataAccess;

    // add a UAAnalogItem
    namespace.addAnalogDataItem({
        componentOf: parentNode,
        nodeId: "s=TemperatureAnalogItem",
        browseName: "TemperatureAnalogItem",
        definition: "(tempA -25) + tempB",
        valuePrecision: 0.5,
        engineeringUnitsRange: { low: 100, high: 200 },
        instrumentRange: { low: -100, high: +200 },
        engineeringUnits: standardUnits.degree_celsius,
        dataType: "Double",
        minimumSamplingInterval: 100, // need to specify the minimum sampling interval when using getter
        value: {
            get: () => new Variant({ dataType: DataType.Double, value: Math.random() + 19.0 })
        }
    });
}

const userManager = {
    isValidUser: (userName: string, password: string) => {
        if (userName === "user1" && password === "password1") {
            return true;
        }
        if (userName === "user2" && password === "password2") {
            return true;
        }
        return false;
    },
    getUserRoles: (username: string) => {
        if (username === "anonymous") {
            return makeRoles("Anonymous");
        }
        if (username === "user1") {
            return makeRoles("AuthenticatedUser;SecurityAdmin");
        }
        if (username === "user2") {
            return makeRoles("AuthenticatedUser;Engineer");
        }
        return makeRoles([]);
    }
};
export interface ExtraServerProperties {
    temperatureVariableId: UAVariable;
    pumpSpeed: UAVariable;
    asyncWriteNode: UAVariable;
    set_point_temperature: number;
}
/**
 * @method build_server_with_temperature_device
 *
 * create and start a fake OPCUA Server that exposes a temperature set point variable.
 *
 *    the SetPoint temperature can be set on the server side by accessing the
 *    'set_point_temperature'  of the return server object.
 *
 *    the SetPoint temperature can be accessed as a Read/Write variable by a opcua client
 *    as "Root/MyDevices/SetPointTemperature". The node id of this variable is stored into
 *    the 'temperatureVariableId' of the server object.
 *
 * @param options {options}
 * @param [options.add_simulation = false] {Boolean} add the simulation nodes in the server
 * @param done {callback}
 * @return {OPCUAServer}
 */
export async function build_server_with_temperature_device(
    options: OPCUAServerOptions & {
        port?: number;
        add_simulation?: boolean;
    }
): Promise<OPCUAServer & ExtraServerProperties> {
    assert(typeof nodesets.standard === "string");
    assert(options.port, "expecting a port number");

    // use mini_nodeset_filename for speed up if not otherwise specified
    options.nodeset_filename = options.nodeset_filename || [nodesets.standard];

    options.userManager = options.userManager || userManager;

    options.serverInfo = options.serverInfo || {
        applicationUri: makeApplicationUrn(os.hostname(), "NodeOPCUA-Server")
    };

    options.serverCertificateManager ??= await createServerCertificateManager(options.port || 0);

    const server = new OPCUAServer(options);
    // we will connect to first server end point

    await prepareFQDN();
    return await _build_server_with_temperature_device(server, options);
}

export async function _build_server_with_temperature_device(
    server_: OPCUAServer,
    options: { port?: number; add_simulation?: boolean }
): Promise<OPCUAServer & ExtraServerProperties> {
    const server = server_ as OPCUAServer & ExtraServerProperties;

    assert(options.port, "expecting a port number");
    //xx console.log("xxx building server with temperature device");

    server.on("session_closed", (session, deleteSubscriptions) => {
        debugLog(" server_with_temperature_device has closed a session :", deleteSubscriptions);
        debugLog(chalk.cyan("              session name: "), session.sessionName.toString());
    });

    await server.initialize();

    const addressSpace = server.engine.addressSpace;
    if (!addressSpace) {
        throw new Error("addressSpace is not defined");
    }

    const namespace = addressSpace.getOwnNamespace();

    const myDevices = namespace.addFolder("ObjectsFolder", { browseName: "MyDevices" });
    assert(myDevices.browseName.toString() === "1:MyDevices");

    // create a variable with a string namespace
    const variable0 = namespace.addVariable({
        componentOf: myDevices,
        browseName: "FanSpeed",
        nodeId: "s=FanSpeed",
        dataType: "Double",
        value: new Variant({ dataType: DataType.Double, value: 1000.0 })
    });
    assert(variable0.nodeId.toString() === "ns=1;s=FanSpeed");

    const setPointTemperatureId = "s=SetPointTemperature";
    // install a Read/Write variable representing a temperature set point of a temperature controller.
    server.temperatureVariableId = namespace.addVariable({
        organizedBy: myDevices,
        browseName: "SetPointTemperature",
        nodeId: setPointTemperatureId,
        dataType: "Double",
        // the write-use-case tests write a caller-supplied StatusCode and SourceTimestamp (OPC 10000-3)
        accessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
        userAccessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
        minimumSamplingInterval: 100, // need to specify the minimum sampling interval when using getter
        value: {
            get: () => new Variant({ dataType: DataType.Double, value: server.set_point_temperature }),
            set: (variant: Variant) => {
                // to do : test if variant can be coerce to Float or Double
                server.set_point_temperature = parseFloat(variant.value);
                return StatusCodes.Good;
            }
        }
    });

    // install a Read-Only variable defined with a fancy Opaque nodeid
    const pumpSpeedId = "b=0102030405060708090a0b0c0d0e0f10";

    server.pumpSpeed = namespace.addVariable({
        componentOf: myDevices,
        browseName: "PumpSpeed",
        nodeId: pumpSpeedId,
        dataType: "Double",
        minimumSamplingInterval: 100, // need to specify the minimum sampling interval when using getter
        value: {
            get: () => {
                const pump_speed = 200 + Math.random();
                return new Variant({ dataType: DataType.Double, value: pump_speed });
            },
            set: (_variant: Variant) => StatusCodes.BadNotWritable
        }
    });
    assert(server.pumpSpeed.nodeId.toString() === `ns=1;${pumpSpeedId}`);

    const endpointUrl = server.getEndpointUrl();
    debugLog("endpointUrl", endpointUrl);
    is_valid_endpointUrl(endpointUrl).should.equal(true);

    if (!server.engine.addressSpace) {
        throw new Error("addressSpace is not defined");
    }
    if (options.add_simulation) {
        await build_address_space_for_conformance_testing(server.engine.addressSpace, {});
    }

    // add a Analog Data Item
    addTestUAAnalogItem(myDevices);

    // add a variable that can be written asynchronously
    const asyncWriteNodeId = "s=AsynchronousVariable";
    let asyncValue = 46;

    server.asyncWriteNode = namespace.addVariable({
        componentOf: myDevices,
        browseName: "AsynchronousVariable",
        nodeId: asyncWriteNodeId,
        dataType: "Double",
        // the write-use-case tests write a caller-supplied StatusCode and SourceTimestamp (OPC 10000-3)
        accessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
        userAccessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
        minimumSamplingInterval: 100,
        value: {
            // asynchronous read
            refreshFunc: (callback: CallbackT<DataValue>) => {
                const dataValue = new DataValue({
                    value: {
                        dataType: DataType.Double,
                        value: asyncValue
                    },
                    sourceTimestamp: new Date()
                });
                // simulate a asynchronous behaviour
                setTimeout(() => {
                    callback(null, dataValue);
                }, 10);
            },
            set: (variant: Variant) => {
                setTimeout(() => {
                    asyncValue = variant.value;
                }, 100);
                return StatusCodes.GoodCompletesAsynchronously;
            }
            // biome-ignore lint/suspicious/noExplicitAny: waiting for API signature in node-opcua
        } as any /* fix me */
    });

    // add a variable that can be written asynchronously and that supports TimeStamps and StatusCodes
    const asyncWriteFullNodeId = "s=AsynchronousFullVariable";
    let asyncWriteFull_dataValue: DataValueOptions = {
        statusCode: StatusCodes.UncertainInitialValue
    };

    server.asyncWriteNode = namespace.addVariable({
        componentOf: myDevices,
        browseName: "AsynchronousFullVariable",
        nodeId: asyncWriteFullNodeId,
        dataType: "Double",
        // the write-use-case tests write a caller-supplied StatusCode and SourceTimestamp (OPC 10000-3)
        accessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
        userAccessLevel: "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite",
        minimumSamplingInterval: 100,
        value: {
            // asynchronous read
            timestamped_get: (callback) => {
                assert(typeof callback === "function", "callback must be a function");
                setTimeout(() => {
                    callback(null, new DataValue(asyncWriteFull_dataValue));
                }, 10);
            },
            // asynchronous write
            // in this case, we are using timestamped_set and not set
            // as we want to control and deal with the dataValue provided by the client write
            // This will allow us to handle more specifically timestamps and statusCodes
            timestamped_set: (dataValue, callback) => {
                assert(typeof callback === "function", "callback must be a function");
                //xxx console.log(chalk.cyan(" DATA VALUE !!!"), chalk.yellow(dataValue.toString()));
                setTimeout(() => {
                    asyncWriteFull_dataValue = new DataValue(dataValue);
                    callback(null);
                }, 250);
            }
        }
    });

    server.set_point_temperature = 20.0;

    await server.start();

    const shutdownReason = server.engine.addressSpace?.rootFolder.objects.server.serverStatus.shutdownReason;
    const _dataValue = shutdownReason?.readValue();
    // console.log("shutdown reason", dataValue.toString());
    shutdownReason?.setValueFromSource({
        dataType: DataType.LocalizedText,
        value: { text: "No Shutdown in progress" }
    });
    return server;
}
