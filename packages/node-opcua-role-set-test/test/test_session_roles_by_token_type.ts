/**
 * The Roles of a Session come from the identity token it presented.
 *
 * `createRoleBasedSecurity` registers a RoleSet resolver that sees the real
 * token and the session context (application, endpoint, certificate). These
 * tests check that the `userManager` bridge adds nothing by user name on top:
 *  - an X509 session whose certificate CN equals a user name gets none of that
 *    user's Roles, only what a rule on the certificate maps;
 *  - a UserName session keeps its Roles, subject to the Role restrictions.
 */
import { AddressSpace, type IServerBase } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { makeMockSessionContext } from "node-opcua-address-space/testHelpers.js";
import {
    CertificatePurpose,
    convertPEMtoDER,
    createSelfSignedCertificate,
    generateKeyPair,
    makeSHA1Thumbprint
} from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { type NodeId, sameNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import { type IRoleRestrictionStore, WellKnownRoleIds } from "node-opcua-role-set-common";
import { createRoleBasedSecurity, type IServerForRoleSet, type RoleBasedSecurity } from "node-opcua-role-set-server";
import {
    IdentityCriteriaType,
    IdentityMappingRuleType,
    MessageSecurityMode,
    UserNameIdentityToken,
    X509IdentityToken
} from "node-opcua-types";
import should from "should";

type TestServer = IServerForRoleSet & IServerBase;

const CLIENT_URI = "urn:example:client";

async function certificate(subject: string, applicationUri: string, purpose: CertificatePurpose): Promise<Buffer> {
    const { privateKey } = await generateKeyPair(2048);
    const { cert } = await createSelfSignedCertificate({ privateKey, subject, applicationUri, purpose, validity: 30 });
    return convertPEMtoDER(cert);
}

describe("Session Roles by identity token type", function (this: Mocha.Suite) {
    this.timeout(60000);

    let addressSpace: AddressSpace;
    let security: RoleBasedSecurity;
    let server: TestServer;
    let adminCertificate: Buffer;
    let applicationCertificate: Buffer;
    let restrictionStore: IRoleRestrictionStore;

    const has = (roles: NodeId[], role: NodeId) => roles.some((r) => sameNodeId(r, role));

    const userNameRoles = (userName: string): NodeId[] =>
        makeMockSessionContext({
            server,
            userIdentityToken: new UserNameIdentityToken({ userName }),
            securityMode: MessageSecurityMode.SignAndEncrypt,
            clientCertificate: applicationCertificate
        }).getCurrentUserRoles();

    const x509Roles = (): NodeId[] =>
        makeMockSessionContext({
            server,
            userIdentityToken: new X509IdentityToken({ certificateData: adminCertificate }),
            securityMode: MessageSecurityMode.SignAndEncrypt,
            clientCertificate: applicationCertificate
        }).getCurrentUserRoles();

    before(async () => {
        addressSpace = AddressSpace.create();
        addressSpace.registerNamespace("http://session-roles-by-token-type-test");
        await generateAddressSpace(addressSpace, [nodesets.standard]);
        security = await createRoleBasedSecurity({
            users: [
                { userName: "admin", password: "admin-pw1", roles: [WellKnownRoleIds.SecurityAdmin] },
                { userName: "operator", password: "operator-pw1", roles: [WellKnownRoleIds.Operator] }
            ]
        });
        server = { roleResolvers: [], engine: { addressSpace }, userManager: security.userManager } as unknown as TestServer;
        const installed = await security.install(server, { userManagement: false });
        restrictionStore = installed.roleSet.restrictionStore;
        adminCertificate = await certificate("CN=admin/O=Example", "urn:example:admin-user", CertificatePurpose.ForApplication);
        applicationCertificate = await certificate("CN=Some Client/O=Example", CLIENT_URI, CertificatePurpose.ForApplication);
    });
    after(() => addressSpace.dispose());

    it("a: an X509 session whose CN is a user name gets none of that user's Roles", () => {
        const roles = x509Roles();
        should(has(roles, WellKnownRoleIds.SecurityAdmin)).eql(false);
        should(has(roles, WellKnownRoleIds.Operator)).eql(false);
    });

    it("b: an X509 session gets the Role a Thumbprint rule maps, and not the Role of the same-named user", () => {
        const rule = new IdentityMappingRuleType({
            criteriaType: IdentityCriteriaType.Thumbprint,
            criteria: makeSHA1Thumbprint(adminCertificate).toString("hex").toUpperCase()
        });
        security.identityStore.addIdentity(WellKnownRoleIds.Observer, rule);
        try {
            const roles = x509Roles();
            should(has(roles, WellKnownRoleIds.Observer)).eql(true);
            should(has(roles, WellKnownRoleIds.SecurityAdmin)).eql(false);
        } finally {
            security.identityStore.removeIdentity(WellKnownRoleIds.Observer, rule);
        }
    });

    it("c: UserName sessions keep the Roles of their account", () => {
        const admin = userNameRoles("admin");
        should(has(admin, WellKnownRoleIds.SecurityAdmin)).eql(true);
        should(has(admin, WellKnownRoleIds.Operator)).eql(false);
        const operator = userNameRoles("operator");
        should(has(operator, WellKnownRoleIds.Operator)).eql(true);
        should(has(operator, WellKnownRoleIds.SecurityAdmin)).eql(false);
    });

    it("d: a UserName session whose client application is excluded from the Role does not get it", () => {
        restrictionStore.addApplication(WellKnownRoleIds.Operator, CLIENT_URI);
        restrictionStore.setApplicationsExclude(WellKnownRoleIds.Operator, true);
        try {
            should(has(userNameRoles("operator"), WellKnownRoleIds.Operator)).eql(false);
            // a Role without restriction is not affected
            should(has(userNameRoles("admin"), WellKnownRoleIds.SecurityAdmin)).eql(true);
        } finally {
            restrictionStore.removeApplication(WellKnownRoleIds.Operator, CLIENT_URI);
        }
        should(has(userNameRoles("operator"), WellKnownRoleIds.Operator)).eql(true);
    });
});
