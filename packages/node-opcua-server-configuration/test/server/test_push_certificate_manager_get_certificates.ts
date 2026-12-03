Error.stackTraceLimit = Infinity;

import fs from "node:fs";
import path from "node:path";
import {
    AddressSpace,
    ContinuationPointManager,
    type IServerBase,
    type ISessionBase,
    makeRoles,
    PseudoSession,
    SessionContext,
    type UAMethod,
    type UAObject,
    WellKnownRoles
} from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { CertificateManager } from "node-opcua-certificate-manager";
import { readCertificateChain, toPem } from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { NodeId, resolveNodeId, sameNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { SecurityPolicy } from "node-opcua-secure-channel";
import { StatusCodes } from "node-opcua-status-code";
import { MessageSecurityMode, UserNameIdentityToken } from "node-opcua-types";
import { DataType, Variant, VariantArrayType } from "node-opcua-variant";
import should from "should";
import {
    ClientPushCertificateManagement,
    eccCertificateTypes,
    installPushCertificateManagement,
    PushCertificateManagerServerImpl,
    rsaCertificateTypesArray
} from "../../dist/index.js";
import { initializeHelpers, produceSignedCertificateChain } from "../helpers/fake_certificate_authority.js";
import { getCertificateDER } from "../helpers/tools.js";

const defaultApplicationGroup = resolveNodeId("ServerConfiguration_CertificateGroups_DefaultApplicationGroup");

describe("Testing PushCertificateManager.getCertificates (OPC 10000-12, 7.10.8)", function (this: Mocha.Suite) {
    this.timeout(120000);

    let _folder: string;
    let counter = 0;

    before(async () => {
        await CertificateManager.disposeAll();
        _folder = await initializeHelpers("GCT", 1);
    });

    after(async () => {
        await CertificateManager.disposeAll();
        CertificateManager.checkAllDisposed();
    });

    async function makeManager(options: { slots?: boolean } = {}) {
        const name = `application-${counter++}`;
        const applicationGroup = new CertificateManager({
            location: path.join(_folder, name),
            ...(options.slots ? { slots: [{ certificateType: "EccNistP256" as const }] } : {})
        });
        const pushManager = new PushCertificateManagerServerImpl({ applicationGroup, applicationUri: `urn:test:${name}` });
        await pushManager.initialize();
        return { applicationGroup, pushManager };
    }

    function isRsaType(typeId: NodeId): boolean {
        return rsaCertificateTypesArray.some((t) => sameNodeId(t, typeId));
    }

    it("GC-1 an application group with one RSA certificate gives one entry", async () => {
        const { applicationGroup, pushManager } = await makeManager();
        const leaf = await getCertificateDER(applicationGroup);

        const result = await pushManager.getCertificates("DefaultApplicationGroup");

        should(result.statusCode).eql(StatusCodes.Good);
        should(result.certificateTypeIds?.length).eql(1);
        should(result.certificates?.length).eql(1);
        should(isRsaType(result.certificateTypeIds?.[0] as NodeId)).eql(true);
        should(result.certificates?.[0].toString("hex")).eql(leaf.toString("hex"));
    });

    it("GC-2 an RSA first certificate and a second slot with a P-256 certificate give two entries", async () => {
        const { applicationGroup, pushManager } = await makeManager({ slots: true });
        const leaf = await getCertificateDER(applicationGroup);
        const slot = applicationGroup.getSlot("EccNistP256");
        should(slot).not.be.undefined();
        await slot?.createSelfSignedCertificate({
            applicationUri: "urn:test:ecc",
            subject: "CN=EccSlot",
            dns: [],
            startDate: new Date(),
            validity: 365
        });
        const eccLeaf = (await slot?.getCertificateChain())?.[0] as Buffer;

        const result = await pushManager.getCertificates("DefaultApplicationGroup");

        should(result.statusCode).eql(StatusCodes.Good);
        should(result.certificateTypeIds?.length).eql(2);
        should(result.certificates?.length).eql(2);
        should(isRsaType(result.certificateTypeIds?.[0] as NodeId)).eql(true);
        should(result.certificateTypeIds?.[1].toString()).eql(eccCertificateTypes.EccNistP256ApplicationCertificateType.toString());
        should(result.certificates?.[0].toString("hex")).eql(leaf.toString("hex"));
        should(result.certificates?.[1].toString("hex")).eql(eccLeaf.toString("hex"));
    });

    it("GC-3 a first certificate file with a chain gives the leaf only", async () => {
        const { applicationGroup, pushManager } = await makeManager();
        await getCertificateDER(applicationGroup);
        const chain = await produceSignedCertificateChain(_folder);
        should(chain.length).be.greaterThanOrEqual(2);
        const certificateFile = path.join(applicationGroup.rootDir, "own/certs/certificate.pem");
        await fs.promises.writeFile(certificateFile, chain.map((c) => toPem(c, "CERTIFICATE")).join("\n"), "utf8");
        should(readCertificateChain(certificateFile).length).eql(chain.length);

        const result = await pushManager.getCertificates("DefaultApplicationGroup");

        should(result.statusCode).eql(StatusCodes.Good);
        should(result.certificates?.length).eql(1);
        should(result.certificates?.[0].toString("hex")).eql(chain[0].toString("hex"));
    });

    it("GC-4 an unknown certificate group gives BadInvalidArgument", async () => {
        const { pushManager } = await makeManager();

        const result = await pushManager.getCertificates(new NodeId(NodeId.NodeIdType.NUMERIC, 99999, 5));

        should(result.statusCode).eql(StatusCodes.BadInvalidArgument);
    });

    it("GC-5 a group with no certificate file gives Good and two empty lists", async () => {
        const { applicationGroup, pushManager } = await makeManager();
        await fs.promises.rm(path.join(applicationGroup.rootDir, "own/certs/certificate.pem"), { force: true });
        await fs.promises.rm(path.join(applicationGroup.rootDir, "own/certs/self_signed_certificate.pem"), { force: true });

        const result = await pushManager.getCertificates("DefaultApplicationGroup");

        should(result.statusCode).eql(StatusCodes.Good);
        should(result.certificateTypeIds).eql([]);
        should(result.certificates).eql([]);
    });

    describe("the method of the ServerConfiguration object", () => {
        let addressSpace: AddressSpace;
        let applicationGroup: CertificateManager;
        let leaf: Buffer;

        const adminServer: IServerBase = {
            userManager: {
                getUserRoles(_userName: string): NodeId[] {
                    return makeRoles([WellKnownRoles.AuthenticatedUser, WellKnownRoles.SecurityAdmin]);
                }
            }
        };
        const restrictedServer: IServerBase = {
            userManager: {
                getUserRoles(_userName: string): NodeId[] {
                    return makeRoles([WellKnownRoles.AuthenticatedUser]);
                }
            }
        };
        const makeSession = (securityMode: MessageSecurityMode): ISessionBase => ({
            userIdentityToken: new UserNameIdentityToken({ userName: "admin" }),
            channel: {
                securityMode,
                securityPolicy: SecurityPolicy.Basic256Sha256,
                clientCertificate: Buffer.from("dummy", "utf-8"),
                getTransportSettings() {
                    return { maxMessageSize: 0 };
                }
            },
            getSessionId() {
                return NodeId.nullNodeId;
            },
            continuationPointManager: new ContinuationPointManager()
        });
        const encryptedSession = makeSession(MessageSecurityMode.SignAndEncrypt);

        function getMethod(): UAMethod {
            const serverConfiguration = addressSpace.rootFolder.objects.server.getChildByName("ServerConfiguration") as UAObject;
            return serverConfiguration.getMethodByName("GetCertificates") as UAMethod;
        }

        async function callMethod(server: IServerBase, session: ISessionBase, inputArguments: Variant[]) {
            const serverConfiguration = addressSpace.rootFolder.objects.server.getChildByName("ServerConfiguration") as UAObject;
            const pseudoSession = new PseudoSession(addressSpace, new SessionContext({ server, session }));
            return await pseudoSession.call({
                objectId: serverConfiguration.nodeId,
                methodId: getMethod().nodeId,
                inputArguments
            });
        }

        const groupArgument = () => [new Variant({ dataType: DataType.NodeId, value: defaultApplicationGroup })];

        before(async () => {
            applicationGroup = new CertificateManager({ location: path.join(_folder, "address-space-application") });
            await applicationGroup.initialize();
            leaf = await getCertificateDER(applicationGroup);

            addressSpace = AddressSpace.create();
            addressSpace.registerNamespace("Private");
            await generateAddressSpace(addressSpace, [nodesets.standard]);
            await installPushCertificateManagement(addressSpace, {
                applicationGroup,
                applicationUri: "urn:test:address-space"
            });
        });

        after(async () => {
            await addressSpace.shutdown();
            addressSpace.dispose();
        });

        it("GC-6 the instance has the method, and a call with an admin context on an encrypted channel gives the two lists", async () => {
            should(getMethod()).not.be.undefined();
            should(getMethod().inputArguments).not.be.undefined();
            should(getMethod().outputArguments).not.be.undefined();

            const result = await callMethod(adminServer, encryptedSession, groupArgument());

            should(result.statusCode).eql(StatusCodes.Good);
            should(result.outputArguments?.[0].dataType).eql(DataType.NodeId);
            should(result.outputArguments?.[0].arrayType).eql(VariantArrayType.Array);
            should(result.outputArguments?.[0].value.length).eql(1);
            should(isRsaType(result.outputArguments?.[0].value[0])).eql(true);
            should(result.outputArguments?.[1].dataType).eql(DataType.ByteString);
            should(result.outputArguments?.[1].arrayType).eql(VariantArrayType.Array);
            should(result.outputArguments?.[1].value[0].toString("hex")).eql(leaf.toString("hex"));
        });

        it("GC-6b the client helper reads the certificates through the method", async () => {
            const pseudoSession = new PseudoSession(
                addressSpace,
                new SessionContext({ server: adminServer, session: encryptedSession })
            );
            const client = new ClientPushCertificateManagement(pseudoSession);

            const result = await client.getCertificates("DefaultApplicationGroup");

            should(result.statusCode).eql(StatusCodes.Good);
            should(result.certificates?.length).eql(1);
            should(result.certificates?.[0].toString("hex")).eql(leaf.toString("hex"));
        });

        it("GC-7 a channel without encryption gives BadSecurityModeInsufficient", async () => {
            const result = await callMethod(adminServer, makeSession(MessageSecurityMode.None), groupArgument());
            should(result.statusCode).eql(StatusCodes.BadSecurityModeInsufficient);
        });

        it("GC-8 a user without the SecurityAdmin role gives BadUserAccessDenied", async () => {
            const result = await callMethod(restrictedServer, encryptedSession, groupArgument());
            should(result.statusCode).eql(StatusCodes.BadUserAccessDenied);
        });

        it("GC-9 an argument that is not a NodeId gives BadInvalidArgument", async () => {
            const result = await callMethod(adminServer, encryptedSession, [
                new Variant({ dataType: DataType.String, value: "x" })
            ]);
            should(result.statusCode).eql(StatusCodes.BadInvalidArgument);
        });

        it("GC-10 the method has the same role permissions and access restrictions as GetRejectedList", () => {
            const serverConfiguration = addressSpace.rootFolder.objects.server.getChildByName("ServerConfiguration") as UAObject;
            const getRejectedList = serverConfiguration.getMethodByName("GetRejectedList") as UAMethod;
            const method = getMethod();
            should(method.rolePermissions).eql(getRejectedList.rolePermissions);
            should(method.accessRestrictions).eql(getRejectedList.accessRestrictions);
            should(method.rolePermissions?.length ?? 0).be.greaterThan(0);
        });
    });
});
