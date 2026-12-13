#!/usr/bin/env tsx
import { createRequire } from "node:module";

// `require` does not exist in an ES module. It is kept rather than replaced by import()
// because import() is async and resolves against the emitted .js, neither of which is
// safe to assume at a call site a tool has not read. Converting one by hand is fine.
const require = createRequire(import.meta.url);

import fs from "node:fs";
import path from "node:path";
import util, { types } from "node:util";
import chalk from "chalk";
import commandLineArgs from "command-line-args";
import commandLineUsage from "command-line-usage";
import Table from "easy-table";
import {
    ApplicationType,
    AttributeIds,
    BrowseDirection,
    ClientMonitoredItem,
    type ClientSecureChannelLayer,
    type ClientSession,
    type ClientSubscription,
    callConditionRefresh,
    coerceMessageSecurityMode,
    coerceNodeId,
    coerceSecurityPolicy,
    constructEventFilter,
    type DataValue,
    dumpEvent,
    hexDump,
    type IBasicSessionAsync,
    MessageSecurityMode,
    makeExpandedNodeId,
    makeNodeId,
    NodeClassMask,
    NodeId,
    ObjectTypeIds,
    OPCUAClient,
    type OPCUAClientOptions,
    ofType,
    type QualifiedName,
    type QueryFirstRequestOptions,
    resolveNodeId,
    SecurityPolicy,
    type UserIdentityInfo,
    UserTokenType,
    VariableIds,
    type Variant
} from "node-opcua";
import { type Certificate, toPem } from "node-opcua-crypto";

const { asTree } = require("treeify");

const here = import.meta.dirname;

function w(str: string, l: number): string {
    return str.padEnd(l).substring(0, l);
}

// a dynamically-built browse tree: { [browseName]: <same shape recursively> }
type BrowseTree = { [browseName: string]: BrowseTree };

// a dynamically-built event-type tree: each node optionally carries its own nodeId,
// plus one child entry per browseName found under it
interface EventTypeNode {
    nodeId?: string;
    [browseName: string]: EventTypeNode | string | undefined;
}

async function enumerateAllConditionTypes(session: ClientSession) {
    const tree: BrowseTree = {};

    const conditionEventTypes: Record<string, string> = {};

    async function findAllNodeOfType(tree1: BrowseTree, typeNodeId1: NodeId, browseName: string) {
        const browseDesc1 = {
            nodeId: typeNodeId1,
            referenceTypeId: resolveNodeId("HasSubtype"),

            browseDirection: BrowseDirection.Forward,
            includeSubtypes: true,
            resultMask: 63
        };
        const browseDesc2 = {
            nodeId: typeNodeId1,
            referenceTypeId: resolveNodeId("HasTypeDefinition"),

            browseDirection: BrowseDirection.Inverse,
            includeSubtypes: true,
            resultMask: 63
        };
        const browseDesc3 = {
            nodeId: typeNodeId1,
            referenceTypeId: resolveNodeId("HasTypeDefinition"),

            browseDirection: BrowseDirection.Forward,
            includeSubtypes: true,
            resultMask: 63
        };

        const nodesToBrowse = [browseDesc1, browseDesc2, browseDesc3];
        const browseResults = await session.browse(nodesToBrowse);

        tree1[browseName] = {};
        browseResults[0].references = browseResults[0].references || [];
        const promises = [];
        for (const reference of browseResults[0].references) {
            conditionEventTypes[reference.nodeId.toString()] = reference.browseName.toString();
            promises.push(findAllNodeOfType(tree1[browseName], reference.nodeId, reference.browseName.toString()));
        }
        await Promise.all(promises);
    }

    const typeNodeId = resolveNodeId("ConditionType");

    await findAllNodeOfType(tree, typeNodeId, "ConditionType");

    return conditionEventTypes;
}

interface AlarmInfo {
    parent: NodeId;
    alarmNodeId: NodeId;
    browseName: QualifiedName;
    typeDefinition: NodeId;
    typeDefinitionName: string;
}

async function enumerateAllAlarmAndConditionInstances(session: ClientSession): Promise<AlarmInfo[]> {
    const found: AlarmInfo[] = [];

    function isConditionEventType(nodeId: NodeId): boolean {
        return Object.hasOwn(conditions, nodeId.toString());
    }

    async function exploreForObjectOfType(session1: ClientSession, nodeId: NodeId) {
        async function worker(elementNodeId: NodeId) {
            const nodeToBrowse = {
                nodeId: elementNodeId,
                referenceTypeId: resolveNodeId("HierarchicalReferences"),

                browseDirection: BrowseDirection.Forward,
                includeSubtypes: true,
                nodeClassMask: 0x1, // Objects
                resultMask: 63
            };

            const browseResult = await session1.browse(nodeToBrowse);

            for (const ref of browseResult.references || []) {
                if (isConditionEventType(ref.typeDefinition)) {
                    //
                    const alarm: AlarmInfo = {
                        parent: elementNodeId,

                        alarmNodeId: ref.nodeId,
                        browseName: ref.browseName,
                        typeDefinition: ref.typeDefinition,
                        typeDefinitionName: conditions[ref.typeDefinition.toString()]
                    };
                    found.push(alarm);
                } else {
                    await worker(ref.nodeId);
                }
            }
        }

        await worker(nodeId);
    }

    const conditions = await enumerateAllConditionTypes(session);

    await exploreForObjectOfType(session, resolveNodeId("RootFolder"));

    return found;
}

async function _getAllEventTypes(session: ClientSession, baseNodeId: NodeId, tree: EventTypeNode) {
    const browseDesc1 = {
        nodeId: baseNodeId,
        referenceTypeId: resolveNodeId("HasSubtype"),

        browseDirection: BrowseDirection.Forward,
        includeSubtypes: true,
        nodeClassMask: NodeClassMask.ObjectType, // Objects
        resultMask: 63
    };
    const browseResult = await session.browse(browseDesc1);

    // to do continuation points
    for (const reference of browseResult.references || []) {
        const subtree: EventTypeNode = { nodeId: reference.nodeId.toString() };
        tree[reference.browseName.toString()] = subtree;
        await _getAllEventTypes(session, reference.nodeId, subtree);
    }
}

/**
 * getAllEventType recursively
 */
async function getAllEventTypes(session: ClientSession) {
    const baseNodeId = makeNodeId(ObjectTypeIds.BaseEventType);
    const result: EventTypeNode = {};
    await _getAllEventTypes(session, baseNodeId, result);
    return result;
}

async function monitorAlarm(session: IBasicSessionAsync, subscription: ClientSubscription, _alarmNodeId: NodeId) {
    try {
        await callConditionRefresh(session, subscription.subscriptionId);
    } catch (err) {
        if (types.isNativeError(err)) {
            console.log(" monitorAlarm failed , may be your server doesn't support A&E", err.message);
        }
    }
}

function getTick() {
    return Date.now();
}

(async () => {
    // tsx bin/simple_client.ts --endpoint  opc.tcp://localhost:53530/OPCUA/SimulationServer --node "ns=5;s=Sinusoid1"
    const optionDefinitions: commandLineUsage.OptionDefinition[] = [
        { name: "endpoint", alias: "e", type: String, description: "the end point to connect to " },
        {
            name: "securityMode",
            alias: "s",
            type: String,
            defaultValue: "None",
            description: "the security mode (  None Sign SignAndEncrypt )"
        },
        {
            name: "securityPolicy",
            alias: "P",
            type: String,
            defaultValue: "None",
            description: `the policy mode : (${Object.keys(SecurityPolicy).join(" - ")})`
        },
        { name: "userName", alias: "u", type: String, description: "specify the user name of a UserNameIdentityToken" },
        { name: "password", alias: "p", type: String, description: "specify the password of a UserNameIdentityToken" },
        { name: "node", alias: "n", type: String, description: "the nodeId of the value to monitor" },
        { name: "timeout", alias: "t", type: Number, description: " the timeout of the session in second =>  (-1 for infinity)" },
        { name: "debug", alias: "d", type: Boolean, description: " display more verbose information" },
        { name: "history", alias: "h", type: Boolean, description: "make an historical read" },
        {
            name: "discovery",
            alias: "D",
            type: String,
            description: "specify the endpoint uri of discovery server (by default same as server endpoint uri)"
        }
    ];
    const sections: commandLineUsage.Section[] = [
        { header: "client_example", content: "connect to a server, browse it and monitor a node" },
        { header: "Options", optionList: optionDefinitions }
    ];
    const argv = commandLineArgs(optionDefinitions);

    const securityMode = coerceMessageSecurityMode(argv.securityMode);
    if (securityMode === MessageSecurityMode.Invalid) {
        throw new Error("Invalid Security mode");
    }

    const securityPolicy = coerceSecurityPolicy(argv.securityPolicy);
    if (securityPolicy === SecurityPolicy.Invalid) {
        throw new Error("Invalid securityPolicy");
    }

    const timeout = (argv.timeout as number) * 1000 || 20000;

    const monitored_node: NodeId = coerceNodeId((argv.node as string) || makeNodeId(VariableIds.Server_ServerStatus_CurrentTime));

    console.log(chalk.cyan("securityMode        = "), securityMode.toString());
    console.log(chalk.cyan("securityPolicy      = "), securityPolicy.toString());
    console.log(chalk.cyan("timeout             = "), timeout ? timeout : " Infinity ");
    console.log(" monitoring node id = ", monitored_node);

    if (!argv.endpoint) {
        console.log(commandLineUsage(sections));
        process.exit(0);
    }
    const discoveryUrl: string = argv.discovery ? (argv.discovery as string) : argv.endpoint || "";

    const doHistory = !!argv.history;

    async function exploreEndpoint(endpointUrl: string): Promise<{ endpointUrl: string; serverCertificate?: Certificate }> {
        const optionsInitial: OPCUAClientOptions = {
            securityMode,
            securityPolicy,

            endpointMustExist: false,
            keepSessionAlive: true,

            connectionStrategy: {
                initialDelay: 2000,
                maxDelay: 10 * 1000,
                maxRetry: 10
            },

            discoveryUrl
        };

        const client = OPCUAClient.create(optionsInitial);

        client.on("backoff", (retry: number, delay: number) => {
            console.log(chalk.bgWhite.yellow("backoff  attempt #"), retry, " retrying in ", delay / 1000.0, " seconds");
        });

        console.log(" connecting to ", chalk.cyan.bold(endpointUrl));
        console.log("    strategy", client.connectionStrategy);

        try {
            await client.connect(endpointUrl);
            console.log(" Connected ! exact endpoint url is ", client.endpointUrl);
        } catch (err) {
            console.log(chalk.red(" Cannot connect to ") + endpointUrl);
            if (types.isNativeError(err)) {
                console.log(" Error = ", err.message);
            }
            throw new Error("Cannot connect to endpoint");
        }

        const endpoints = await client.getEndpoints();

        if (argv.debug) {
            fs.writeFileSync("tmp/endpoints.log", JSON.stringify(endpoints, null, " "));
            console.log(endpoints);
        }

        const table = new Table();

        let serverCertificate: Certificate | undefined;

        let i = 0;
        for (const endpoint of endpoints) {
            table.cell("endpoint", `${endpoint.endpointUrl}`);
            table.cell("Application URI", endpoint.server.applicationUri);
            table.cell("Product URI", endpoint.server.productUri);
            table.cell("Application Name", endpoint.server.applicationName.text);
            table.cell("Security Mode", MessageSecurityMode[endpoint.securityMode].toString());
            table.cell("securityPolicyUri", endpoint.securityPolicyUri);
            table.cell("Type", ApplicationType[endpoint.server.applicationType]);
            table.cell("certificate", "..." /*endpoint.serverCertificate*/);
            endpoint.server.discoveryUrls = endpoint.server.discoveryUrls || [];
            table.cell("discoveryUrls", endpoint.server.discoveryUrls.join(" - "));

            serverCertificate = endpoint.serverCertificate;

            const certificate_filename = path.join(here, `../certificates/PKI/server_certificate${i}.pem`);

            if (serverCertificate) {
                fs.writeFile(certificate_filename, toPem(serverCertificate, "CERTIFICATE"), () => {
                    /**/
                });
            }
            table.newRow();
            i++;
        }
        console.log(table.toString());

        for (const endpoint of endpoints) {
            console.log(
                "Identify Token for : Security Mode=",
                endpoint.securityMode.toString(),
                " Policy=",
                endpoint.securityPolicyUri
            );
            const table2 = new Table();
            for (const token of endpoint.userIdentityTokens || []) {
                table2.cell("policyId", token.policyId);
                table2.cell("tokenType", token.tokenType.toString());
                table2.cell("issuedTokenType", token.issuedTokenType);
                table2.cell("issuerEndpointUrl", token.issuerEndpointUrl);
                table2.cell("securityPolicyUri", token.securityPolicyUri);
                table2.newRow();
            }
            console.log(table2.toString());
        }
        await client.disconnect();

        // reconnect using the correct end point URL now
        console.log(chalk.cyan("Server Certificate :"));
        if (serverCertificate) {
            console.log(chalk.yellow(hexDump(serverCertificate)));
        }

        console.log(" adjusted endpoint Url =", client.endpointUrl);

        return { endpointUrl: client.endpointUrl, serverCertificate };
    }

    async function main() {
        const { endpointUrl, serverCertificate } = await exploreEndpoint(argv.endpoint);

        const options = {
            securityMode,
            securityPolicy,

            // we can specify here server certificate
            serverCertificate,

            defaultSecureTokenLifetime: 40000,

            endpointMustExist: false,

            connectionStrategy: {
                initialDelay: 2000,
                maxDelay: 10 * 1000,
                maxRetry: 10
            }
        };
        console.log("Options = ", options.securityMode.toString(), options.securityPolicy.toString());

        const client = OPCUAClient.create(options);

        console.log(" --------------------------------- Now connecting again to ", chalk.cyan.bold(endpointUrl));
        await client.connect(endpointUrl);

        console.log(" Connected ! exact endpoint url is ", client.endpointUrl);
        let userIdentity: UserIdentityInfo = { type: UserTokenType.Anonymous }; // anonymous
        if (argv.userName && argv.password) {
            userIdentity = {
                type: UserTokenType.UserName,

                password: argv.password as string,
                userName: argv.userName as string
            };
        }

        console.log(" now creating Session !");
        const session = await client.createSession(userIdentity);
        client.on("connection_reestablished", () => {
            console.log(chalk.bgWhite.red(" !!!!!!!!!!!!!!!!!!!!!!!!  CONNECTION RE-ESTABLISHED !!!!!!!!!!!!!!!!!!!"));
        });
        console.log(chalk.yellow(" session created"));
        console.log(" sessionId : ", session.sessionId.toString());

        client.on("backoff", (retry: number, delay: number) => {
            console.log(chalk.bgWhite.yellow("backoff  attempt #"), retry, " retrying in ", delay / 1000.0, " seconds");
        });
        client.on("start_reconnection", () => {
            console.log(chalk.bgWhite.red(" !!!!!!!!!!!!!!!!!!!!!!!!  Starting Reconnection !!!!!!!!!!!!!!!!!!!"));
        });

        // -----------------------------------------------------------------------------------------------------------
        //   NAMESPACE
        //   display namespace array
        // -----------------------------------------------------------------------------------------------------------
        const server_NamespaceArray_Id = makeNodeId(VariableIds.Server_NamespaceArray); // ns=0;i=2006

        const dataValue = await session.readVariableValue(server_NamespaceArray_Id);

        console.log(" --- NAMESPACE ARRAY ---");
        const namespaceArray = dataValue.value.value;
        for (const namespace of namespaceArray) {
            console.log(" Namespace ", namespace.index, "  : ", namespace);
        }
        console.log(" -----------------------");

        // -----------------------------------------------------------------------------------------------------------
        //   enumerate all EVENT TYPES
        // -----------------------------------------------------------------------------------------------------------
        const result = await getAllEventTypes(session);
        console.log(chalk.cyan("---------------------------------------------------- All Event Types "));
        console.log(asTree(result, true, true));
        console.log(" -----------------------");

        const t1: number = 0;
        let t2: number = 0;

        function print_stat() {
            t2 = Date.now();
            const str = util.format(
                "R= %d W= %d T=%d t= %d",
                client.bytesRead,
                client.bytesWritten,
                client.transactionsPerformed,
                t2 - t1
            );
            console.log(chalk.yellow.bold(str));
        }
        client.removeListener("receive_response", print_stat);

        // -----------------------------------------------------------------------------------------------------------------
        // enumerate all Condition Types exposed by the server
        // -----------------------------------------------------------------------------------------------------------------

        console.log(
            "--------------------------------------------------------------- Enumerate all Condition Types exposed by the server"
        );
        const conditionTree = await enumerateAllConditionTypes(session);
        console.log(asTree(conditionTree, true, true));
        console.log(
            " -----------------------------------------------------------------------------------------------------------------"
        );

        // -----------------------------------------------------------------------------------------------------------------
        // enumerate all objects that have an Alarm & Condition instances
        // -----------------------------------------------------------------------------------------------------------------

        const alarms = await enumerateAllAlarmAndConditionInstances(session);

        console.log(" -------------------------------------------------------------- Alarms & Conditions ------------------------");
        for (const alarm of alarms) {
            console.log(
                "parent = ",
                chalk.cyan(w(alarm.parent.toString(), 30)),
                chalk.green.bold(w(alarm.typeDefinitionName, 30)),
                "alarmName = ",
                chalk.cyan(w(alarm.browseName.toString(), 30)),
                chalk.yellow(w(alarm.alarmNodeId.toString(), 40))
            );
        }
        console.log(
            " -----------------------------------------------------------------------------------------------------------------"
        );

        // -----------------------------------------------------------------------------------------------------------------
        // Testing if server implements QueryFirst
        // -----------------------------------------------------------------------------------------------------------------
        try {
            console.log(" ----------------------------------------------------------  Testing QueryFirst");
            const queryFirstRequest: QueryFirstRequestOptions = {
                view: {
                    viewId: NodeId.nullNodeId
                },

                nodeTypes: [
                    {
                        typeDefinitionNode: makeExpandedNodeId("i=58"),

                        includeSubTypes: true,

                        dataToReturn: [
                            {
                                attributeId: AttributeIds.AccessLevel,
                                relativePath: undefined
                            }
                        ]
                    }
                ]
            };

            const _queryFirstResult = await session.queryFirst(queryFirstRequest);
            _queryFirstResult;
            console.log(
                " -----------------------------------------------------------------------------------------------------------------"
            );
        } catch (err) {
            if (types.isNativeError(err)) {
                console.log(" Server is not supporting queryFirst err=", err.message);
            }
        }
        // create Read
        if (doHistory) {
            console.log(" ---------------------------------------------------------- History Read------------------------");
            const now = Date.now();
            const start = now - 1000; // read 1 seconds of history
            const historicalReadResult = await session.readHistoryValue(monitored_node, new Date(start), new Date(now));
            console.log(historicalReadResult.toString());
            console.log(
                " -----------------------------------------------------------------------------------------------------------------"
            );
        }

        // ----------------------------------------------------------------------------------
        // create subscription
        // ----------------------------------------------------------------------------------
        console.log(" ----------------------------------------------------------  Create Subscription ");
        const parameters = {
            maxNotificationsPerPublish: 10,
            priority: 10,
            publishingEnabled: true,
            requestedLifetimeCount: 1000,
            requestedMaxKeepAliveCount: 12,
            requestedPublishingInterval: 2000
        };

        const subscription = await session.createSubscription2(parameters);

        let t = getTick();

        console.log("started subscription :", subscription?.subscriptionId);
        console.log(" revised parameters ");
        console.log(
            "  revised maxKeepAliveCount  ",
            subscription?.maxKeepAliveCount,
            " ( requested ",
            `${parameters.requestedMaxKeepAliveCount})`
        );
        console.log(
            "  revised lifetimeCount      ",
            subscription?.lifetimeCount,
            " ( requested ",
            `${parameters.requestedLifetimeCount})`
        );
        console.log(
            "  revised publishingInterval ",
            subscription?.publishingInterval,
            " ( requested ",
            `${parameters.requestedPublishingInterval})`
        );

        subscription
            .on("internal_error", (err: Error) => {
                console.log(" received internal error", err.message);
            })
            .on("keepalive", () => {
                const t4 = getTick();
                const span = t4 - t;
                t = t4;
                console.log(
                    "keepalive ",
                    span / 1000,
                    "sec",
                    " pending request on server = ",
                    (subscription as unknown as { publishEngine: { nbPendingPublishRequests: number } }).publishEngine
                        .nbPendingPublishRequests
                );
            })
            .on("terminated", () => {
                /* */
            });

        try {
            const results1 = await subscription.getMonitoredItems();
            console.log("MonitoredItems clientHandles", results1.clientHandles);
            console.log("MonitoredItems serverHandles", results1.serverHandles);
        } catch (err) {
            if (types.isNativeError(err)) {
                console.log("Server doesn't seems to implement getMonitoredItems method ", err.message);
            }
        }
        // get_monitored_item

        // monitor_a_variable_node_value
        console.log("Monitoring monitor_a_variable_node_value");

        // ---------------------------------------------------------------
        //  monitor a variable node value
        // ---------------------------------------------------------------
        console.log(" Monitoring node ", monitored_node.toString());
        const monitoredItem = ClientMonitoredItem.create(
            subscription,
            {
                attributeId: AttributeIds.Value,
                nodeId: monitored_node
            },
            {
                discardOldest: true,
                queueSize: 10000,
                samplingInterval: 1000
                // xx filter:  { parameterTypeId: "ns=0;i=0",  encodingMask: 0 },
            }
        );
        monitoredItem.on("initialized", () => {
            console.log("monitoredItem initialized");
        });
        monitoredItem.on("changed", (dataValue1: DataValue) => {
            console.log(monitoredItem.itemToMonitor.nodeId.toString(), ` value has changed to ${dataValue1.value.toString()}`);
        });
        monitoredItem.on("err", (err_message: string) => {
            console.log(monitoredItem.itemToMonitor.nodeId.toString(), chalk.red(" ERROR"), err_message);
        });

        const results = await subscription.getMonitoredItems();
        console.log("MonitoredItems clientHandles", results.clientHandles);
        console.log("MonitoredItems serverHandles", results.serverHandles);

        console.log("Monitoring monitor_the_object_events");

        // ---------------------------------------------------------------
        //  monitor the object events
        // ---------------------------------------------------------------

        const baseEventTypeId = "i=2041"; // BaseEventType;
        const serverObjectId = "i=2253";

        const fields = [
            "EventId",
            "EventType",
            "SourceNode",
            "SourceName",
            "Time",
            "ReceiveTime",
            "Message",
            "Severity",

            // ConditionType
            "ConditionClassId",
            "ConditionClassName",
            "ConditionName",
            "BranchId",
            "Retain",
            "EnabledState",
            "Quality",
            "LastSeverity",
            "Comment",
            "ClientUserId",

            // AcknowledgeConditionType
            "AckedState",
            "ConfirmedState",

            // AlarmConditionType
            "ActiveState",
            "InputNode",
            "SuppressedState",

            "HighLimit",
            "LowLimit",
            "HighHighLimit",
            "LowLowLimit",

            "Value"
        ];

        const eventFilter = constructEventFilter(fields, ofType("ConditionType"));

        const event_monitoringItem = ClientMonitoredItem.create(
            subscription,
            {
                attributeId: AttributeIds.EventNotifier,
                nodeId: serverObjectId
            },
            {
                discardOldest: true,
                filter: eventFilter,
                queueSize: 100000
            }
        );

        event_monitoringItem.on("initialized", () => {
            console.log("event_monitoringItem initialized");
        });

        event_monitoringItem.on("changed", (eventFields: Variant[]) => {
            dumpEvent(session, fields, eventFields);
        });

        event_monitoringItem.on("err", (err_message: string) => {
            console.log(chalk.red("event_monitoringItem ", baseEventTypeId, " ERROR"), err_message);
        });

        console.log("--------------------------------------------- Monitoring alarms");
        const alarmNodeId = coerceNodeId("ns=2;s=1:Colours/EastTank?Green");
        await monitorAlarm(session, subscription, alarmNodeId);

        console.log("Starting timer ", timeout);
        if (timeout > 0) {
            // simulate a connection break at t =timeout/2
            setTimeout(() => {
                console.log(chalk.red("  -------------------------------------------------------------------- "));
                console.log(chalk.red("  --                               SIMULATE CONNECTION BREAK        -- "));
                console.log(chalk.red("  -------------------------------------------------------------------- "));
                const secureChannel = (client as unknown as { _secureChannel: ClientSecureChannelLayer })._secureChannel;
                secureChannel.forceConnectionBreak();
            }, timeout);
        }

        await new Promise((resolve) => process.once("SIGINT", resolve));
        console.log(" user interruption ...");
        console.log(chalk.red.bold(" Received client interruption from user "));
        console.log(chalk.red.bold(" shutting down ..."));

        console.log(" closing session");
        await session.close();
        console.log(" session closed");

        console.log(" Calling disconnect");
        await client.disconnect();
        console.log(chalk.cyan(" disconnected"));

        console.log("success !!   ");
        process.exit(0);
    }

    main().catch((err) => {
        console.error(err);
        process.exitCode = 1;
    });
})();
