import "should";

import { type NodeId, resolveNodeId } from "node-opcua-nodeid";
import { MessageSecurityMode, UserNameIdentityToken } from "node-opcua-types";

import { type IRoleResolutionContext, type IServerBase, WellKnownRoles } from "../dist/api/index.js";
import { makeMockSessionContext } from "../testHelpers.js";

describe("SessionContext: the role array of the application", () => {
    const observer = resolveNodeId(WellKnownRoles.Observer);
    const securityAdmin = resolveNodeId(WellKnownRoles.SecurityAdmin);
    const authenticatedUser = resolveNodeId(WellKnownRoles.AuthenticatedUser);
    const names = (roles: NodeId[]) => roles.map((role) => role.toString());

    // an application that keeps one array for each user, and returns that array
    const makeServer = (stored: NodeId[], resolveRoles: (context?: IRoleResolutionContext) => NodeId[]): IServerBase => ({
        userManager: { getUserRoles: () => stored },
        roleResolvers: [{ resolveRoles: (_token, context) => resolveRoles(context) }]
    });
    const rolesOfNewSession = (server: IServerBase, securityMode = MessageSecurityMode.SignAndEncrypt) =>
        makeMockSessionContext({
            userIdentityToken: new UserNameIdentityToken({ userName: "carol" }),
            securityMode,
            server
        }).getCurrentUserRoles();

    it("should not change the array that getUserRoles returns", () => {
        const stored = [observer];
        const server = makeServer(stored, () => [securityAdmin]);
        names(rolesOfNewSession(server)).should.eql(names([observer, securityAdmin, authenticatedUser]));
        names(stored).should.eql(names([observer]));
    });

    it("should accept a frozen array", () => {
        const server = makeServer(Object.freeze([observer]) as NodeId[], () => [securityAdmin]);
        names(rolesOfNewSession(server)).should.eql(names([observer, securityAdmin, authenticatedUser]));
    });

    it("should follow a resolver that no longer gives a role", () => {
        let granted = [securityAdmin];
        const server = makeServer([observer], () => granted);
        names(rolesOfNewSession(server)).should.containEql(securityAdmin.toString());
        granted = [];
        names(rolesOfNewSession(server)).should.eql(names([observer, authenticatedUser]));
    });

    it("should resolve the roles of each session from its own channel", () => {
        const server = makeServer([observer], (context) =>
            context?.securityMode === MessageSecurityMode.SignAndEncrypt ? [securityAdmin] : []
        );
        names(rolesOfNewSession(server)).should.containEql(securityAdmin.toString());
        names(rolesOfNewSession(server, MessageSecurityMode.Sign)).should.eql(names([observer, authenticatedUser]));
    });

    it("should give the caller its own array when a role policy override answers", () => {
        const stored = [observer];
        const server: IServerBase = { rolePolicyOverride: { getUserRoles: () => stored } };
        rolesOfNewSession(server).push(securityAdmin);
        names(stored).should.eql(names([observer]));
        names(rolesOfNewSession(server)).should.eql(names([observer]));
    });
});
