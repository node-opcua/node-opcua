import type { CompactAddressSpace } from "node-opcua-address-space";
import { SessionContext } from "node-opcua-address-space";
import { nodesetSourceFromFile } from "node-opcua-address-space/nodeJS.js";
import { WellKnownRoles } from "node-opcua-constants";
import { AttributeIds, BrowseDirection, ResultMask } from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import { resolveNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { ReadRequest } from "node-opcua-service-read";
import { StatusCodes } from "node-opcua-status-code";
import { AnonymousIdentityToken, BrowseDescription, PermissionType, WriteValue } from "node-opcua-types";
import { DataType, Variant } from "node-opcua-variant";
import should from "should";
import { ServerEngine } from "../dist/server_engine.js";

describe("ServerEngine with a compact address space: one namespace table for both spaces", function () {
    this.timeout(60000);
    let engine: ServerEngine;
    let compact: CompactAddressSpace;
    const context = SessionContext.defaultContext;

    before((done) => {
        engine = new ServerEngine({ applicationUri: "urn:test:compact:ns" });
        // the server's own namespace takes index 1 before any companion model; DI is given as a
        // source object, not a path, as an application may
        engine.initialize({ nodesets: [nodesets.standard, nodesetSourceFromFile(nodesets.di)], compactAddressSpace: true }, () => {
            compact = engine.compactAddressSpace as CompactAddressSpace;
            done();
        });
    });
    after(async () => {
        await engine.shutdown();
    });

    it("gives a companion nodeset the same index in both spaces", () => {
        const uris = engine.addressSpace?.getNamespaceArray().map((n) => n.namespaceUri) ?? [];
        should(uris[2]).eql("http://opcfoundation.org/UA/DI/");
        should(compact.namespaceUris).eql(uris);
        const deviceSet = compact.findNode("ns=2;i=5001");
        should(deviceSet?.browseName.toString()).eql("2:DeviceSet");
        should(compact.findNode("ns=1;i=5001")).eql(null, "nothing of DI sits under the server's own index");
    });

    it("serves a compact node typed by the companion nodeset, registered after it", async () => {
        const ns = engine.registerCompactNamespace("urn:test:compact:ns:plant");
        should(ns).eql(3);
        should(compact.namespaceUris.length).eql(4);
        const deviceSet = compact.findNode("ns=2;i=5001") as never;
        const device = compact.addObject({
            browseName: "Pump",
            organizedBy: deviceSet,
            typeDefinition: "ns=2;i=1002" /* DeviceType */
        });
        compact.addVariable({
            nodeId: `ns=${ns};s=Speed`,
            browseName: "Speed",
            componentOf: device,
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 }
        });
        const values = engine.readSync(
            context,
            new ReadRequest({ nodesToRead: [{ nodeId: `ns=${ns};s=Speed`, attributeId: AttributeIds.Value }] })
        );
        should(values[0].statusCode).eql(StatusCodes.Good);
        const browse = (
            await engine.browse(context, [
                new BrowseDescription({
                    nodeId: "ns=2;i=5001",
                    browseDirection: BrowseDirection.Forward,
                    referenceTypeId: "ns=0;i=33",
                    includeSubtypes: true,
                    nodeClassMask: 0,
                    resultMask: ResultMask.BrowseName | ResultMask.TypeDefinition
                })
            ])
        )[0];
        const pump = (browse.references ?? []).find((r) => r.browseName.name === "Pump");
        should(pump?.nodeId.namespace).eql(ns);
        should(pump?.typeDefinition.toString()).eql("ns=2;i=1002");
    });

    it("enforces the default role permissions set on a compact namespace, and follows their changes", async () => {
        const ns = engine.registerCompactNamespace("urn:test:compact:ns:defaults");
        compact.addVariable({
            nodeId: `ns=${ns};s=Level`,
            browseName: "Level",
            organizedBy: compact.findNode("ns=0;i=85") as never,
            dataType: "Int32",
            value: { dataType: DataType.Int32, value: 7 }
        });
        const session = engine.createSession({ sessionTimeout: 10000 });
        session.userIdentityToken = new AnonymousIdentityToken();
        const anonymous = session.sessionContext;
        const read = () =>
            engine.readSync(
                anonymous,
                new ReadRequest({ nodesToRead: [{ nodeId: `ns=${ns};s=Level`, attributeId: AttributeIds.Value }] })
            )[0].statusCode;
        const write = async () =>
            (
                await engine.write(anonymous, [
                    new WriteValue({
                        nodeId: `ns=${ns};s=Level`,
                        attributeId: AttributeIds.Value,
                        value: new DataValue({ value: new Variant({ dataType: DataType.Int32, value: 9 }) })
                    })
                ])
            )[0];

        should(read()).eql(StatusCodes.Good, "no policy yet: the session reads");

        // the namespace grants Browse and Read to the Operator role only
        const namespace = engine.addressSpace?.getNamespace("urn:test:compact:ns:defaults");
        namespace?.setDefaultRolePermissions([
            { roleId: resolveNodeId(WellKnownRoles.Operator), permissions: PermissionType.Browse | PermissionType.Read }
        ]);
        should(read()).eql(StatusCodes.BadUserAccessDenied);
        should(await write()).eql(StatusCodes.BadUserAccessDenied);

        // the policy removed: the session reads again
        namespace?.setDefaultRolePermissions(null);
        should(read()).eql(StatusCodes.Good);
        await engine.closeSession(session.authenticationToken, true, "CloseSession");
    });

    it("finds a node by nsu= NodeId, as the address space does", async () => {
        const namespaceUri = "urn:test:compact:ns:nsu";
        const ns = engine.registerCompactNamespace(namespaceUri);
        compact.addVariable({
            nodeId: `ns=${ns};s=Flow`,
            browseName: "Flow",
            organizedBy: "ns=0;i=85",
            dataType: "Double",
            value: { dataType: DataType.Double, value: 1 }
        });
        // the finder and the address space must accept the same forms: a caller that holds one
        // of them cannot know which of the two spaces serves the node it asks for
        const byIndex = engine.nodeFinder.findNode(`ns=${ns};s=Flow`);
        should(byIndex?.nodeId.toString()).eql(`ns=${ns};s=Flow`);
        const byUri = engine.nodeFinder.findNode(`nsu=${namespaceUri};s=Flow`);
        should(byUri?.nodeId.toString()).eql(`ns=${ns};s=Flow`);
        // and the same for a node object, which the finder hands to the address space
        const server = engine.nodeFinder.findNode("nsu=http://opcfoundation.org/UA/;i=2253");
        should(server?.nodeId.toString()).eql("ns=0;i=2253");
        should(engine.addressSpace?.findNode(`nsu=${namespaceUri};s=Flow`)).eql(
            null,
            "the node objects do not hold a node of a compact namespace"
        );
    });
});
