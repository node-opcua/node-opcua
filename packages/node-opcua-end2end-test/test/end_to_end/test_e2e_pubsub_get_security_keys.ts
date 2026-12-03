import {
    type AddressSpace,
    DataType,
    installPubSubKeyService,
    MessageSecurityMode,
    MethodIds,
    makePermissionFlag,
    makeRoles,
    ObjectIds,
    OPCUACertificateManager,
    OPCUAClient,
    OPCUAServer,
    SecurityPolicy,
    StatusCodes,
    UserTokenType,
    Variant,
    VariantArrayType,
    WellKnownRoles
} from "node-opcua";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import should from "should";
import { tmpFolderFor } from "../../test_helpers/paths.js";

// OPC 10000-14 v1.05 §8.3.2: GetSecurityKeys needs an encrypted channel and the Call permission
// of the user on the SecurityGroup.
describe("GetSecurityKeys on a real server", () => {
    const port = 5898;
    const policy = "http://opcfoundation.org/UA/SecurityPolicy#PubSub-Aes128-CTR";
    let server: OPCUAServer;
    let certificateManager: OPCUACertificateManager;

    before(async () => {
        certificateManager = new OPCUACertificateManager({
            automaticallyAcceptUnknownCertificate: true,
            rootFolder: tmpFolderFor("pubsub_get_security_keys")
        });
        await certificateManager.initialize();
        server = new OPCUAServer({
            port,
            serverCertificateManager: certificateManager,
            userManager: {
                getUserRoles: (username: string) =>
                    username === "keyuser" ? makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.Operator]) : [],
                isValidUser: (username: string, password: string) => username === "keyuser" && password === (() => "secret")()
            }
        });
        await server.initialize();
        installPubSubKeyService(server.engine.addressSpace as AddressSpace, {
            securityGroups: [
                {
                    securityGroupId: "group1",
                    securityPolicyUri: policy,
                    keyLifetime: 60000,
                    maxFutureKeyCount: 2,
                    maxPastKeyCount: 1,
                    rolePermissions: [{ roleId: WellKnownRoles.Operator, permissions: makePermissionFlag("Browse | Call") }]
                }
            ]
        });
        await server.start();
    });
    after(async () => {
        await server.shutdown();
        await certificateManager.dispose();
    });

    async function getSecurityKeys(securityMode: MessageSecurityMode, userName?: string) {
        const client = OPCUAClient.create({
            endpointMustExist: false,
            securityMode,
            securityPolicy: securityMode === MessageSecurityMode.None ? SecurityPolicy.None : SecurityPolicy.Basic256Sha256,
            clientCertificateManager: certificateManager
        });
        const userIdentity = userName
            ? { type: UserTokenType.UserName as const, userName, password: (() => "secret")() }
            : { type: UserTokenType.Anonymous as const };
        return await client.withSessionAsync({ endpointUrl: server.getEndpointUrl(), userIdentity }, async (session) => {
            return await session.call({
                objectId: ObjectIds.PublishSubscribe,
                methodId: MethodIds.PublishSubscribe_GetSecurityKeys,
                inputArguments: [
                    new Variant({ dataType: DataType.String, value: "group1" }),
                    new Variant({ dataType: DataType.UInt32, value: 0 }),
                    new Variant({ dataType: DataType.UInt32, value: 10 })
                ]
            });
        });
    }

    it("refuses a channel without encryption, and gives the keys on an encrypted channel", async () => {
        const refused = await getSecurityKeys(MessageSecurityMode.None);
        should(refused.statusCode).eql(StatusCodes.BadSecurityModeInsufficient);

        const result = await getSecurityKeys(MessageSecurityMode.SignAndEncrypt, "keyuser");
        should(result.statusCode).eql(StatusCodes.Good);
        const out = result.outputArguments ?? [];
        should(out[0].value).eql(policy);
        should(out[1].value).eql(1);
        should(out[2].arrayType).eql(VariantArrayType.Array);
        should((out[2].value as Buffer[]).length).eql(3);
        // signing key 32 + encrypting key 16 + key nonce 4 bytes for PubSub-Aes128-CTR
        should((out[2].value as Buffer[])[0].length).eql(52);
        should(out[4].value).eql(60000);
    });
});
