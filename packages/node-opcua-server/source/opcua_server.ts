/**
 * @module node-opcua-server
 */

import { callbackify, types } from "node:util";
import chalk from "chalk";
import {
    type EventTypeLike,
    ensureDatatypeExtracted,
    type IRolePolicyOverride,
    type IRoleResolver,
    type IServerBase,
    type ISessionContext,
    innerBrowse,
    innerBrowseNext,
    type NodeSetLoaderOptions,
    type NodesetSource,
    type PseudoVariant,
    type PseudoVariantBoolean,
    type PseudoVariantByteString,
    type PseudoVariantDateTime,
    type PseudoVariantDuration,
    type PseudoVariantExtensionObject,
    type PseudoVariantExtensionObjectArray,
    type PseudoVariantLocalizedText,
    type PseudoVariantNodeId,
    type PseudoVariantString,
    type PseudoVariantStringPredefined,
    type RaiseEventData,
    type RoleIdLike,
    SessionContext,
    type UAEventType,
    type UAObject,
    type UAObjectType,
    type UAVariable,
    type UAView,
    type UnresolvedPermissionPolicy
} from "node-opcua-address-space";
import type { HistoryStore, MethodResult } from "node-opcua-address-space-base";
import type { StoreAddressSpaceOptions } from "node-opcua-address-space-store";
import { assert } from "node-opcua-assert";
import type { ByteString, UAString } from "node-opcua-basic-types";
import { BinaryStream } from "node-opcua-binary-stream";
import { getDefaultCertificateManager, type OPCUACertificateManager } from "node-opcua-certificate-manager";
import {
    DiskCertificateKeyPairProvider,
    type ICertificateChainProvider,
    OpaqueCertificateKeyPairProvider,
    ResolvedCertificateKeyPairProvider,
    ServerState
} from "node-opcua-common";
import {
    type Certificate,
    combine_der,
    exploreCertificate,
    makeSHA1Thumbprint,
    type Nonce,
    split_der
} from "node-opcua-crypto/web";
import {
    AttributeIds,
    DiagnosticInfo,
    filterDiagnosticOperationLevel,
    filterDiagnosticServiceLevel,
    LocalizedText,
    NodeClass,
    RESPONSE_DIAGNOSTICS_MASK_ALL
} from "node-opcua-data-model";
import { DataValue } from "node-opcua-data-value";
import type { PreciseClock } from "node-opcua-date-time";
import { checkDebugFlag, dump, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import { extractFullyQualifiedDomainName, getFullyQualifiedDomainName, isIPAddress } from "node-opcua-hostname";
import { NodeId } from "node-opcua-nodeid";
import { ObjectRegistry } from "node-opcua-object-registry";
import {
    assertSecurityPolicyIsAvailable,
    asymmetricDecryptWithKeyOps,
    coerceSecurityPolicy,
    computeSignature,
    computeSignatureAsync,
    forgetEncodedNodesToWrite,
    fromURI,
    getCryptoFactory,
    MAX_NONCE_LENGTH,
    type Message,
    MessageSecurityMode,
    makeClientSignatureData,
    makeEcdhKeyHeader,
    makeServerSignatureData,
    makeSignedEphemeralKey,
    makeUserTokenSignatureData,
    nonceAlreadyBeenUsed,
    type Request,
    type Response,
    readEccEncryptedSecret,
    readEcdhPolicyUri,
    SecurityPolicy,
    type SecurityPolicyDefinition,
    type ServerSecureChannelLayer,
    type SignatureData,
    signChannelBoundData,
    usesChannelBoundSignatures,
    usesEccEncryptedSecret,
    verifyChannelBoundData,
    verifySignature
} from "node-opcua-secure-channel";
import { BrowseNextRequest, BrowseNextResponse, BrowseRequest, BrowseResponse } from "node-opcua-service-browse";
import { CallRequest, CallResponse } from "node-opcua-service-call";
import { ApplicationType, UserTokenType } from "node-opcua-service-endpoints";
import { HistoryReadRequest, HistoryReadResponse, type HistoryReadResult, HistoryUpdateResponse } from "node-opcua-service-history";
import {
    AddNodesResponse,
    AddReferencesResponse,
    DeleteNodesResponse,
    DeleteReferencesResponse
} from "node-opcua-service-node-management";
import { QueryFirstResponse, QueryNextResponse } from "node-opcua-service-query";
import { type ReadRequest, ReadResponse, ReadValueId, TimestampsToReturn } from "node-opcua-service-read";
import {
    RegisterNodesRequest,
    RegisterNodesResponse,
    UnregisterNodesRequest,
    UnregisterNodesResponse
} from "node-opcua-service-register-node";
import type { ChannelSecurityToken, OpenSecureChannelRequest } from "node-opcua-service-secure-channel";
import {
    ActivateSessionRequest,
    ActivateSessionResponse,
    AnonymousIdentityToken,
    CloseSessionRequest,
    CloseSessionResponse,
    CreateSessionRequest,
    CreateSessionResponse,
    UserNameIdentityToken,
    X509IdentityToken
} from "node-opcua-service-session";
import {
    CreateMonitoredItemsRequest,
    CreateMonitoredItemsResponse,
    CreateSubscriptionRequest,
    CreateSubscriptionResponse,
    DeleteMonitoredItemsRequest,
    DeleteMonitoredItemsResponse,
    DeleteSubscriptionsRequest,
    DeleteSubscriptionsResponse,
    ModifyMonitoredItemsRequest,
    ModifyMonitoredItemsResponse,
    ModifySubscriptionRequest,
    ModifySubscriptionResponse,
    MonitoredItemModifyResult,
    PublishRequest,
    PublishResponse,
    RepublishRequest,
    RepublishResponse,
    SetMonitoringModeRequest,
    SetMonitoringModeResponse,
    SetPublishingModeRequest,
    SetPublishingModeResponse,
    SetTriggeringRequest,
    SetTriggeringResponse,
    TransferSubscriptionsRequest,
    TransferSubscriptionsResponse
} from "node-opcua-service-subscription";
import {
    TranslateBrowsePathsToNodeIdsRequest,
    TranslateBrowsePathsToNodeIdsResponse
} from "node-opcua-service-translate-browse-path";
import { WriteRequest, WriteResponse } from "node-opcua-service-write";
import { type CallbackT, coerceStatusCode, StatusCode, StatusCodes } from "node-opcua-status-code";
import {
    type ApplicationDescriptionOptions,
    type BrowseDescriptionOptions,
    type BrowseResult,
    type BuildInfo,
    type BuildInfoOptions,
    CancelResponse,
    EndpointDescription,
    IssuedIdentityToken,
    type MonitoredItemCreateResult,
    type MonitoredItemModifyRequest,
    MonitoringMode,
    ServiceFault,
    type UserIdentityToken,
    type UserTokenPolicy,
    WriteValue
} from "node-opcua-types";
import { isNullOrUndefined, matchUri, randomBytes } from "node-opcua-utils";
import { DataType, type Variant, VariantArrayType } from "node-opcua-variant";
import { withCallback } from "thenify-ex";
import { OPCUABaseServer, type OPCUABaseServerOptions } from "./base_server.js";
import { extractPasswordFromDecryptedBlob } from "./extract_password_from_blob.js";
import { Factory } from "./factory.js";
import type { IChannelData } from "./i_channel_data.js";
import type { IRegisterServerManager } from "./i_register_server_manager.js";
import type { ISocketData } from "./i_socket_data.js";
import { type LeanReadHost, leanRead } from "./lean_read.js";
import { type LeanWriteHost, leanWrite } from "./lean_write.js";
import type { INodeFinder } from "./monitorable_node.js";
import { MonitoredItem } from "./monitored_item.js";
// The version is a constant written at build time (tools/generate-package-version.mjs), not a read
// of package.json at load: an application bundled into one file has no manifest beside it. A check
// in the lint job keeps it equal to package.json, so a wrong version is never advertised to a client.
import { packageVersion } from "./package_version.js";
import { ensurePublishSubscribeIsBrowsable } from "./publish_subscribe_structure.js";
import { RegisterServerManager } from "./register_server_manager.js";
import { RegisterServerManagerHidden } from "./register_server_manager_hidden.js";
import { RegisterServerManagerMDNSONLY } from "./register_server_manager_mdns_only.js";
import { ReverseConnectManager, type ReverseConnectOptions } from "./reverse_connect_manager.js";
import type { SamplingFunc } from "./sampling_func.js";
import type { ServerCapabilitiesOptions } from "./server_capabilities.js";
import {
    type AdvertisedEndpoint,
    type EndpointDescriptionEx,
    type IServerTransportSettings,
    normalizeAdvertisedEndpoints,
    OPCUAServerEndPoint,
    parseOpcTcpUrl
} from "./server_end_point.js";
import { type ClosingReason, type CreateSessionOption, ServerEngine, type ServerEngineOptions } from "./server_engine.js";
import type { IServerEngineForServer } from "./server_engine_interface.js";
import type { ServerSession } from "./server_session.js";
import type { CreateMonitoredItemHook, DeleteMonitoredItemHook, Subscription } from "./server_subscription.js";
import { makeUserManager, type UAUserManagerBase, type UserManagerOptions } from "./user_manager.js";
import { bindRoleSet } from "./user_manager_ua.js";

function isSubscriptionIdInvalid(subscriptionId: number): boolean {
    return subscriptionId < 0 || subscriptionId >= 0xffffffff;
}
const debugLog = make_debugLog("opcua_server");
const doDebug = checkDebugFlag("opcua_server");
const errorLog = make_errorLog("opcua_server");
const warningLog = make_warningLog("opcua_server");

const default_maxConnectionsPerEndpoint = 10;

function g_sendError(
    channel: ServerSecureChannelLayer,
    message: Message,
    _ResponseClass: ResponseClassType,
    statusCode: StatusCode
): void {
    const response = new ServiceFault({
        responseHeader: { serviceResult: statusCode }
    });
    channel.send_response("MSG", response, message);
}

/** log the failure of a request, and answer the client with a generic ServiceFault */
function g_answerInternalError(
    channel: ServerSecureChannelLayer,
    message: Message,
    ResponseClass: ResponseClassType,
    err: unknown
): void {
    errorLog("Internal error while handling a request", (err as Error)?.message);
    try {
        g_sendError(channel, message, ResponseClass, StatusCodes.BadInternalError);
    } catch (err2) {
        errorLog("Cannot send the ServiceFault", (err2 as Error)?.message);
    }
}

const default_build_info: BuildInfoOptions = {
    manufacturerName: "NodeOPCUA : MIT Licence ( see http://node-opcua.github.io/)",
    productName: "NodeOPCUA-Server",
    productUri: null, // << should be same as default_server_info.productUri?
    softwareVersion: packageVersion,
    buildNumber: "0",
    buildDate: new Date(2020, 1, 1)
    // xx buildDate: fs.statSync(package_json_file).mtime
};

const minSessionTimeout = 100; // 100 milliseconds
const defaultSessionTimeout = 1000 * 30; // 30 seconds
const maxSessionTimeout = 1000 * 60 * 50; // 50 minutes
let unnamed_session_count = 0;

type ResponseClassType =
    | typeof BrowseResponse
    | typeof BrowseNextResponse
    | typeof CallResponse
    | typeof CreateMonitoredItemsResponse
    | typeof CreateSubscriptionResponse
    | typeof DeleteSubscriptionsResponse
    | typeof HistoryReadResponse
    | typeof ModifyMonitoredItemsResponse
    | typeof ModifySubscriptionResponse
    | typeof ReadResponse
    | typeof RegisterNodesResponse
    | typeof RepublishResponse
    | typeof SetPublishingModeResponse
    | typeof SetTriggeringResponse
    | typeof TransferSubscriptionsResponse
    | typeof TranslateBrowsePathsToNodeIdsResponse
    | typeof UnregisterNodesResponse
    | typeof WriteResponse;

function _adjust_session_timeout(sessionTimeout: number) {
    let revisedSessionTimeout = sessionTimeout || defaultSessionTimeout;
    revisedSessionTimeout = Math.min(revisedSessionTimeout, maxSessionTimeout);
    revisedSessionTimeout = Math.max(revisedSessionTimeout, minSessionTimeout);
    return revisedSessionTimeout;
}

function channel_has_session(channel: ServerSecureChannelLayer, session: ServerSession): boolean {
    // a session is on the channel it was attached to: _attach_channel and _detach_channel
    // keep channel.sessionTokens in step, and this is asked on every request
    return session.channel === channel;
}

function moveSessionToChannel(session: ServerSession, channel: ServerSecureChannelLayer) {
    /* c8 ignore next */
    doDebug && debugLog("moveSessionToChannel sessionId", session.nodeId, " channelId=", channel.channelId);
    if (session.publishEngine) {
        session.publishEngine.cancelPendingPublishRequestBeforeChannelChange();
    }

    session._detach_channel();
    session._attach_channel(channel);

    assert(session.channel?.channelId === channel.channelId);
}

function getRequiredEndpointInfo(endpoint: EndpointDescription) {
    assert(endpoint instanceof EndpointDescription);
    // https://reference.opcfoundation.org/v104/Core/docs/Part4/5.6.2/
    // https://reference.opcfoundation.org/v105/Core/docs/Part4/5.6.2/
    const e = new EndpointDescription({
        endpointUrl: endpoint.endpointUrl,
        securityLevel: endpoint.securityLevel,
        securityMode: endpoint.securityMode,
        securityPolicyUri: endpoint.securityPolicyUri,
        server: {
            applicationUri: endpoint.server.applicationUri,
            applicationType: endpoint.server.applicationType,
            applicationName: endpoint.server.applicationName,
            productUri: endpoint.server.productUri
        },
        transportProfileUri: endpoint.transportProfileUri,
        userIdentityTokens: endpoint.userIdentityTokens
    });
    // reduce even further by explicitly setting unwanted members to null
    e.server.applicationName = new LocalizedText({ text: "" });
    // xx e.server.applicationType = null as any;
    e.server.gatewayServerUri = null;
    e.server.discoveryProfileUri = null;
    e.server.discoveryUrls = null;
    e.serverCertificate = null as unknown as Buffer;
    return e;
}

// serverUri  String This value is only specified if the EndpointDescription has a gatewayServerUri.
//            This value is the applicationUri from the EndpointDescription which is the applicationUri for the
//            underlying Server. The type EndpointDescription is defined in 7.10.

function _serverEndpointsForCreateSessionResponse(server: OPCUAServerCore, endpointUrl: string | null, serverUri: string | null) {
    serverUri = null; // unused then

    // https://reference.opcfoundation.org/v104/Core/docs/Part4/5.6.2/
    // https://reference.opcfoundation.org/v105/Core/docs/Part4/5.6.2/
    return server
        .findMatchingEndpoints(endpointUrl)
        .filter((e) => !(e as unknown as { restricted: boolean }).restricted) // remove restricted endpoints
        .filter((e) => matchUri(e.endpointUrl, endpointUrl))
        .map(getRequiredEndpointInfo);
}

function adjustSecurityPolicy(channel: ServerSecureChannelLayer, userTokenPolicy_securityPolicyUri: UAString): SecurityPolicy {
    // check that userIdentityToken
    let securityPolicy = fromURI(userTokenPolicy_securityPolicyUri);

    // if the security policy is not specified we use the session security policy
    if (securityPolicy === SecurityPolicy.Invalid) {
        securityPolicy = fromURI(channel.securityPolicy);
        assert(securityPolicy !== SecurityPolicy.Invalid);
    }
    return securityPolicy;
}

function findUserTokenByPolicy(
    endpoint_description: EndpointDescription,
    userTokenType: UserTokenType,
    policyId: SecurityPolicy | string | null
): UserTokenPolicy | null {
    assert(endpoint_description instanceof EndpointDescription);
    if (!endpoint_description.userIdentityTokens) {
        return null;
    }
    const r = endpoint_description.userIdentityTokens.filter(
        (userIdentity: UserTokenPolicy) =>
            userIdentity.tokenType === userTokenType && (!policyId || userIdentity.policyId === policyId)
    );
    return r.length === 0 ? null : r[0];
}

function findUserTokenPolicy(endpoint_description: EndpointDescription, userTokenType: UserTokenType): UserTokenPolicy | null {
    assert(endpoint_description instanceof EndpointDescription);
    if (!endpoint_description.userIdentityTokens) {
        return null;
    }
    const r = endpoint_description.userIdentityTokens.filter((userIdentity: UserTokenPolicy) => {
        assert(userIdentity.tokenType !== undefined);
        return userIdentity.tokenType === userTokenType;
    });
    return r.length === 0 ? null : r[0];
}

function createAnonymousIdentityToken(endpoint_desc: EndpointDescription) {
    assert(endpoint_desc instanceof EndpointDescription);
    const userTokenPolicy = findUserTokenPolicy(endpoint_desc, UserTokenType.Anonymous);
    if (!userTokenPolicy) {
        throw new Error("Cannot find ANONYMOUS user token policy in end point description");
    }
    return new AnonymousIdentityToken({ policyId: userTokenPolicy.policyId });
}

function sameIdentityToken(token1?: UserIdentityToken, token2?: UserIdentityToken): boolean {
    if (!token1 && !token2) {
        return true;
    }
    if (!token1 || !token2) {
        return false;
    }
    if (token1 instanceof UserNameIdentityToken) {
        if (!(token2 instanceof UserNameIdentityToken)) {
            return false;
        }
        if (token1.userName !== token2.userName) {
            return false;
        }
        if (token1.password.toString("hex") !== token2.password.toString("hex")) {
            // note pasword hash may be different from two request and cannot be verified at this stage
            // we assume that we have a valid password
            // NOT CALLING return false;
        }
        return true;
    } else if (token1 instanceof AnonymousIdentityToken) {
        if (!(token2 instanceof AnonymousIdentityToken)) {
            return false;
        }
        if (token1.policyId !== token2.policyId) {
            return false;
        }
        return true;
    } else if (token1 instanceof X509IdentityToken) {
        if (!(token2 instanceof X509IdentityToken) || !token2.certificateData) {
            return false;
        }
        return Buffer.compare(token1.certificateData, token2.certificateData) === 0;
    }
    // other token types cannot be compared: consider the user as different
    return false;
}
/**
 * the user token types the endpoints of an OPCUAServer can advertise
 * (UserTokenType.IssuedToken has no UserTokenPolicy builder yet, see server_end_point.ts)
 */
const supportedUserTokenTypes: readonly UserTokenType[] = [
    UserTokenType.Anonymous,
    UserTokenType.UserName,
    UserTokenType.Certificate
];

/**
 * compute the user token types an endpoint advertises from the
 * `userTokenTypes` and `allowAnonymous` options.
 *
 * - `undefined` stays `undefined`, so the endpoint keeps its defaults
 *   (and still removes Anonymous when allowAnonymous is false)
 * - `allowAnonymous: false` removes Anonymous from the list
 * - unsupported token types (IssuedToken, Invalid) are ignored
 * - a list that ends up empty is a configuration error: no session could be activated
 *
 * @internal
 */
function resolveUserTokenTypes(
    userTokenTypes: UserTokenType[] | undefined,
    allowAnonymous: boolean,
    { silent }: { silent?: boolean } = {}
): UserTokenType[] | undefined {
    if (userTokenTypes === undefined || userTokenTypes === null) {
        return undefined;
    }
    if (!Array.isArray(userTokenTypes)) {
        throw new Error("userTokenTypes must be an array of UserTokenType");
    }
    const unsupported = userTokenTypes.filter((t) => !supportedUserTokenTypes.includes(t));
    if (unsupported.length > 0 && !silent) {
        warningLog(
            "userTokenTypes: ignoring unsupported user token type(s)",
            unsupported.map((t) => UserTokenType[t] ?? t).join(", ")
        );
    }
    let result = [...new Set(userTokenTypes.filter((t) => supportedUserTokenTypes.includes(t)))];
    if (!allowAnonymous && result.includes(UserTokenType.Anonymous)) {
        if (!silent) {
            warningLog("userTokenTypes contains UserTokenType.Anonymous but allowAnonymous is false: Anonymous is not advertised");
        }
        result = result.filter((t) => t !== UserTokenType.Anonymous);
    }
    if (result.length === 0) {
        throw new Error(
            "userTokenTypes: no supported user token type left (after applying allowAnonymous); " +
                "no client could activate a session on this endpoint"
        );
    }
    return result;
}

function getTokenType(userIdentityToken: UserIdentityToken): UserTokenType {
    if (userIdentityToken instanceof AnonymousIdentityToken) {
        return UserTokenType.Anonymous;
    } else if (userIdentityToken instanceof UserNameIdentityToken) {
        return UserTokenType.UserName;
    } else if (userIdentityToken instanceof IssuedIdentityToken) {
        return UserTokenType.IssuedToken;
    } else if (userIdentityToken instanceof X509IdentityToken) {
        return UserTokenType.Certificate;
    }
    return UserTokenType.Invalid;
}
/**
 * The clientCertificate parameter of a CreateSession Service call (OPC 10000-4 v1.05.07 §5.7.2), normalized
 * the same way on every path that reads it: an absent or zero-length certificate becomes null,
 * never an empty Buffer. Used by both the success and the refused CreateSession audit paths so
 * they read the same value and cannot drift apart.
 */
function getRequestClientCertificate(request: CreateSessionRequest): Certificate | null {
    return request.clientCertificate && request.clientCertificate.length > 0 ? request.clientCertificate : null;
}

/**
 * OPC 10000-6 defines a certificate thumbprint as the SHA-1 hash of the DER-encoded certificate
 * (this is also how node-opcua-certificate-manager and ServerSecureChannelLayer#_prepare_response_security_header
 * compute and format every other certificate thumbprint it raises or checks). Returns null when
 * there is no certificate, never the base64 of the certificate itself.
 */
function thumbprint(certificate?: Certificate | null): string | null {
    return certificate ? makeSHA1Thumbprint(certificate).toString("hex") : null;
}

/**
 * OPC 10000-5 v1.05.06 §6.4.2 BaseEventType / Severity:
 *
 * "Severity is an indication of the urgency of the Event. This is also commonly called
 * "priority". Values will range from 1 to 1 000, with 1 being the lowest severity and 1 000
 * being the highest. Typically, a severity of 1 would indicate an Event which is informational
 * in nature, while a value of 1 000 would indicate an Event of catastrophic nature [...] it is
 * recommended that Server developers map Events of high urgency into the OPC severity range of
 * 667 to 1 000 [...] and Events of low urgency into OPC severities of 1 to 333."
 *
 * The spec gives a range and a recommended banding, not per-EventType values, and has no
 * audit-specific guidance beyond this. These two constants are this server's own choice, used
 * by every "Audit*EventType" raised below instead of a magic number at each of the nine call
 * sites:
 *  - AUDIT_SEVERITY_INFO: a normal, successful operation (a session created, activated or
 *    closed) - informational, in the recommended 1-333 "low urgency" band.
 *  - AUDIT_SEVERITY_SECURITY_FAILURE: a security failure an operator watching audit events
 *    needs to see (an untrusted/expired/revoked/mismatched certificate, a rejected
 *    ActivateSession such as an invalid user signature, a URL mismatch) - in the recommended
 *    667-1 000 "high urgency" band.
 *
 * The CreateSession and session-closed events hardcode status = true - they are only ever raised
 * after the operation already succeeded - and the certificate / URL events are only ever reached
 * on the corresponding failure. The AuditActivateSessionEventType is raised on both outcomes, so
 * its Status and Severity follow the outcome (see raiseAuditActivateSessionEventType).
 */
const AUDIT_SEVERITY_INFO = 100;
const AUDIT_SEVERITY_SECURITY_FAILURE = 900;

/**
 * OPC 10000-5 v1.05.06 §6.4.8 AuditCreateSessionEventType:
 *
 * "The ClientUserId is not available for this call thus this parameter shall be set to the
 * 'System/CreateSession'."
 *
 * No UserIdentityToken exists yet at CreateSession time (it is only supplied in the later
 * ActivateSession call), hence the fixed literal rather than a derived value. Used at the
 * AuditCreateSessionEventType raise site of the CreateSession service below.
 */
const CLIENT_USER_ID_CREATE_SESSION = "System/CreateSession";

/**
 * OPC 10000-5 6.4.3 AuditEventType / ClientUserId:
 *
 * "The ClientUserId identifies the user of the client requesting an action. The ClientUserId
 * can be obtained from the UserIdentityToken passed in the ActivateSession call. If the
 * UserIdentityToken is a UserNameIdentityToken then the ClientUserId shall be the UserName.
 * If the UserIdentityToken is an X509IdentityToken then the ClientUserId shall be the X509
 * Subject Name of the Certificate. [...] If an AnonymousIdentityToken is being used, the
 * ClientUserId shall be null."
 *
 * Mirrors the identity classification already used for RBAC role resolution
 * (node-opcua-address-space/api/session_context.ts#getUserName), adapted to the audit
 * semantics above (anonymous -> "" rather than the literal string "anonymous").
 *
 * IssuedIdentityToken is deliberately left as "": the spec's rule for it depends on parsing
 * the token as a JWT and reading its `iss`/`sub` claims, and no tested JWT-decoding path
 * exists anywhere else in this codebase to reuse. Guessing at one here, for a security audit
 * field, risks reporting a wrong identity - which is worse than reporting none. Certificate
 * parsing is wrapped in try/catch because a malformed X509IdentityToken must not prevent the
 * audit event (or the ActivateSession response) from being raised.
 */
function getClientUserIdForAudit(userIdentityToken?: UserIdentityToken | null): string {
    if (!userIdentityToken || userIdentityToken instanceof AnonymousIdentityToken) {
        return "";
    }
    if (userIdentityToken instanceof UserNameIdentityToken) {
        return typeof userIdentityToken.userName === "string" ? userIdentityToken.userName : "";
    }
    if (userIdentityToken instanceof X509IdentityToken) {
        try {
            const cert = Array.isArray(userIdentityToken.certificateData)
                ? userIdentityToken.certificateData[0]
                : userIdentityToken.certificateData;
            const certInfo = exploreCertificate(cert);
            const subjectCommonName = certInfo.tbsCertificate.subject.commonName;
            return typeof subjectCommonName === "string" ? subjectCommonName : "";
        } catch {
            return "";
        }
    }
    // IssuedIdentityToken or any future/unknown token type: see comment above.
    return "";
}

/*=== private
 *
 * perform the read operation on a given node for a monitored item.
 * this method DOES NOT apply to Variable Values attribute
 *
 * @param self
 * @param oldValue
 * @param node
 * @param itemToMonitor
 * @private
 */
function monitoredItem_read_and_record_value(
    self: MonitoredItem,
    context: ISessionContext,
    oldValue: DataValue,
    node: UAVariable,
    itemToMonitor: ReadValueId,
    callback: (err: Error | null, dataValue?: DataValue) => void,
    _clock?: PreciseClock
) {
    assert(self instanceof MonitoredItem);
    assert(oldValue instanceof DataValue);
    assert(itemToMonitor.attributeId === AttributeIds.Value);

    const dataValue = node.readAttribute(context, itemToMonitor.attributeId, itemToMonitor.indexRange, itemToMonitor.dataEncoding);

    callback(null, dataValue);
}

/*== private
 * this method applies to Variable Values attribute
 * @private
 */
function monitoredItem_read_and_record_value_async(
    _self: MonitoredItem,
    context: ISessionContext,
    _oldValue: DataValue,
    node: UAVariable,
    _itemToMonitor: ReadValueId,
    callback: (err: Error | null, dataValue?: DataValue) => void,
    clock?: PreciseClock
) {
    // runs on every sample of every monitored item, so it asserts nothing: it is only chosen by
    // build_scanning_node_function for the Value attribute of a node that has readValueAsync
    node.readValueAsync(context, callback, clock);
}

function build_scanning_node_function(nodeFinder: INodeFinder, itemToMonitor: ReadValueId): SamplingFunc {
    assert(itemToMonitor instanceof ReadValueId);

    const node = nodeFinder.findNode(itemToMonitor.nodeId) as unknown as UAVariable;

    /* c8 ignore start */
    if (!node) {
        errorLog(" INVALID NODE ID  , ", itemToMonitor.nodeId.toString());
        dump(itemToMonitor);
        return (
            _sessionContext: ISessionContext,
            _oldData: DataValue,
            callback: (err: Error | null, dataValue?: DataValue) => void
        ) => {
            callback(
                null,
                new DataValue({
                    statusCode: StatusCodes.BadNodeIdUnknown,
                    value: { dataType: DataType.Null, value: 0 }
                })
            );
        };
    }
    /* c8 ignore stop */

    ///// !!monitoredItem.setNode(node);

    if (itemToMonitor.attributeId === AttributeIds.Value) {
        const monitoredItem_read_and_record_value_func =
            itemToMonitor.attributeId === AttributeIds.Value && typeof node.readValueAsync === "function"
                ? monitoredItem_read_and_record_value_async
                : monitoredItem_read_and_record_value;

        return function func(
            this: MonitoredItem,
            sessionContext: ISessionContext,
            oldDataValue: DataValue,
            callback: (err: Error | null, dataValue?: DataValue) => void,
            clock?: PreciseClock
        ) {
            monitoredItem_read_and_record_value_func(this, sessionContext, oldDataValue, node, itemToMonitor, callback, clock);
        };
    } else {
        // Attributes, other than the  Value  Attribute, are only monitored for a change in value.
        // The filter is not used for these  Attributes. Any change in value for these  Attributes
        // causes a  Notification  to be  generated.

        // only record value when it has changed
        return function func(
            this: MonitoredItem,
            sessionContext: ISessionContext,
            oldDataValue: DataValue,
            callback: (err: Error | null, dataValue?: DataValue) => void
        ) {
            assert(this instanceof MonitoredItem);
            assert(oldDataValue instanceof DataValue);
            assert(typeof callback === "function");
            const newDataValue = node.readAttribute(sessionContext, itemToMonitor.attributeId);
            callback(null, newDataValue);
        };
    }
}

/**
 * the sampling function of a monitored item: a read of its node, found on the node objects or
 * on the compact address space
 * @internal exported for the engine tests
 */
export function prepareMonitoredItem(_context: ISessionContext, nodeFinder: INodeFinder, monitoredItem: MonitoredItem): void {
    // MonitoredItem.itemToMonitor is always constructed as a real ReadValueId instance (see defaultItemToMonitor
    // in monitored_item.ts), even though its declared type is the looser ReadValueIdOptions
    const itemToMonitor = monitoredItem.itemToMonitor as ReadValueId;
    const readNodeFunc = build_scanning_node_function(nodeFinder, itemToMonitor);
    monitoredItem.samplingFunc = readNodeFunc;
}

function isMonitoringModeValid(monitoringMode: MonitoringMode): boolean {
    assert(MonitoringMode.Invalid !== undefined);
    return monitoringMode !== MonitoringMode.Invalid && monitoringMode <= MonitoringMode.Reporting;
}

function _installRegisterServerManager(self: OPCUAServerCore) {
    assert(self instanceof OPCUAServerCore);
    assert(!self.registerServerManager);

    /* c8 ignore start */
    if (!self.registerServerMethod) {
        throw new Error("Internal Error");
    }
    /* c8 ignore stop */

    switch (self.registerServerMethod) {
        case RegisterServerMethod.HIDDEN:
            self.registerServerManager = new RegisterServerManagerHidden({
                server: self
            });
            break;
        case RegisterServerMethod.MDNS:
            self.registerServerManager = new RegisterServerManagerMDNSONLY({
                server: self
            });
            break;
        case RegisterServerMethod.LDS:
            self.registerServerManager = new RegisterServerManager({
                discoveryServerEndpointUrl: self.discoveryServerEndpointUrl,
                server: self
            });
            break;
        /* c8 ignore start */
        default:
            throw new Error("Invalid switch");
        /* c8 ignore stop */
    }

    self.registerServerManager.on("serverRegistrationPending", () => {
        /**
         * emitted when the server is trying to registered the LDS
         * but when the connection to the lds has failed
         * serverRegistrationPending is sent when the backoff signal of the
         * connection process is raised
         * @event serverRegistrationPending
         */
        /* c8 ignore next */
        doDebug && debugLog("serverRegistrationPending");
        self.emit("serverRegistrationPending");
    });
    self.registerServerManager.on("serverRegistered", () => {
        /**
         * emitted when the server is successfully registered to the LDS
         * @event serverRegistered
         */
        /* c8 ignore next */
        doDebug && debugLog("serverRegistered");
        self.emit("serverRegistered");
    });
    self.registerServerManager.on("serverRegistrationRenewed", () => {
        /**
         * emitted when the server has successfully renewed its registration to the LDS
         * @event serverRegistrationRenewed
         */
        /* c8 ignore next */
        doDebug && debugLog("serverRegistrationRenewed");
        self.emit("serverRegistrationRenewed");
    });

    self.registerServerManager.on("serverUnregistered", () => {
        /* c8 ignore next */
        doDebug && debugLog("serverUnregistered");
        /**
         * emitted when the server is successfully unregistered to the LDS
         * ( for instance during shutdown)
         * @event serverUnregistered
         */
        self.emit("serverUnregistered");
    });
}

function validate_applicationUri(channel: ServerSecureChannelLayer, request: CreateSessionRequest): boolean {
    const applicationUri = request.clientDescription.applicationUri || "";
    const clientCertificate = request.clientCertificate;
    // if session is insecure there is no need to check certificate information
    if (channel.securityMode === MessageSecurityMode.None) {
        return true; // assume correct
    }
    if (!clientCertificate || clientCertificate.length === 0) {
        return false; // no certificate: the applicationUri cannot be bound to one
    }
    const e = exploreCertificate(clientCertificate);
    const uniformResourceIdentifier = e.tbsCertificate.extensions?.subjectAltName?.uniformResourceIdentifier ?? null;
    const applicationUriFromCert =
        uniformResourceIdentifier && uniformResourceIdentifier.length > 0 ? uniformResourceIdentifier[0] : null;

    /* c8 ignore start */
    if (applicationUriFromCert !== applicationUri) {
        errorLog("BadCertificateUriInvalid!");
        errorLog("applicationUri           = ", applicationUri);
        errorLog("applicationUriFromCert   = ", applicationUriFromCert);
    }
    /* c8 ignore stop */

    return applicationUriFromCert === applicationUri;
}

/**
 * True when the first (leaf) certificate of `a` and of `b` has the same bytes.
 * Each value is one DER certificate or a chain of DER certificates.
 */
function sameLeafCertificate(a: Certificate, b: Certificate): boolean {
    const leafA = split_der(a)[0];
    const leafB = split_der(b)[0];
    return !!leafA && !!leafB && leafA.equals(leafB);
}

/**
 * OPC 10000-4 v1.05.07 CreateSession: the Certificates of OpenSecureChannel and of CreateSession
 * shall be the same. They are not provided and not verified if the security policy is None.
 * An empty certificate in the request is refused (fail closed).
 */
function validate_clientCertificate_is_the_one_of_the_channel(
    channel: ServerSecureChannelLayer,
    request: CreateSessionRequest
): boolean {
    if (channel.securityMode === MessageSecurityMode.None) {
        return true;
    }
    const requestCertificate = request.clientCertificate;
    const channelCertificate = channel.clientCertificate;
    if (!requestCertificate || requestCertificate.length === 0 || !channelCertificate || channelCertificate.length === 0) {
        return false; // an empty certificate carries no identity to compare
    }
    return sameLeafCertificate(requestCertificate, channelCertificate);
}

/**
 * Raises the AuditCreateSessionEventType of a refused CreateSession call.
 *
 * OPC 10000-5 v1.05.06 §6.4.8: SourceName "Session/CreateSession"; "The ClientUserId is not available for
 * this call thus this parameter shall be set to the 'System/CreateSession'"; ClientCertificate "is
 * the clientCertificate parameter of the CreateSession Service call". 6.4.7: "If no session context
 * exists (e.g. for a failed CreateSession Service call) the SessionId shall be null." The
 * RevisedSessionTimeout "is the returned revisedSessionTimeout parameter", and a refused call returns
 * none, so it stays null.
 */
function raiseAuditCreateSessionFailure(
    server: OPCUAServerCore,
    request: CreateSessionRequest,
    channel: ServerSecureChannelLayer,
    statusCode: StatusCode
): void {
    if (!server.isAuditing) {
        return;
    }
    const clientCertificate = getRequestClientCertificate(request);
    server.raiseEvent("AuditCreateSessionEventType", {
        /* OPC 10000-5 v1.05.06 §6.4.3 AuditEventType */
        actionTimeStamp: { dataType: "DateTime", value: new Date() },
        status: { dataType: "Boolean", value: false },
        severity: { dataType: "UInt16", value: AUDIT_SEVERITY_SECURITY_FAILURE },
        // OPC 10000-4 v1.05.07 §6.5.6: "For the failure case the Message for Events of this type should
        // include a description of why the Service failed."
        message: { dataType: "LocalizedText", value: { text: `CreateSession rejected: ${statusCode.name}` } },
        serverId: { dataType: "String", value: server.serverInfo.applicationUri || "" },
        clientAuditEntryId: { dataType: "String", value: request.requestHeader.auditEntryId ?? "" },
        clientUserId: { dataType: "String", value: CLIENT_USER_ID_CREATE_SESSION },
        sourceName: { dataType: "String", value: "Session/CreateSession" },

        /* OPC 10000-5 v1.05.06 §6.4.7 AuditSessionEventType */
        sessionId: { dataType: "NodeId", value: new NodeId() },

        /* OPC 10000-5 v1.05.06 §6.4.8 AuditCreateSessionEventType */
        secureChannelId: { dataType: "String", value: channel.channelId?.toString() ?? "" },
        clientCertificate: { dataType: "ByteString", value: clientCertificate },
        clientCertificateThumbprint: { dataType: "String", value: thumbprint(clientCertificate) }
    });
}

function validate_security_endpoint(
    server: OPCUAServerCore,
    request: CreateSessionRequest,
    channel: ServerSecureChannelLayer
): {
    errCode: StatusCode;
    endpoint?: EndpointDescription;
} {
    /* c8 ignore next */
    doDebug && debugLog("validate_security_endpoint = ", request.endpointUrl);
    let endpoints = server.findMatchingEndpoints(request.endpointUrl);
    // endpointUrl String The network address that the Client used to access the Session Endpoint.
    //             The HostName portion of the URL should be one of the HostNames for the application that are
    //             specified in the Server’s ApplicationInstanceCertificate (see 7.2). The Server shall raise an
    //             AuditUrlMismatchEventType event if the URL does not match the Server’s HostNames.
    //             AuditUrlMismatchEventType event type is defined in Part 5.
    //             The Server uses this information for diagnostics and to determine the set of
    //             EndpointDescriptions to return in the response.
    // ToDo: check endpointUrl validity and emit an AuditUrlMismatchEventType event if not

    // sometime endpoints have a extra leading "/" that can be ignored
    // don't be too harsh.
    let urlMatched = true;
    if (endpoints.length === 0 && request.endpointUrl?.endsWith("/")) {
        endpoints = server.findMatchingEndpoints(request.endpointUrl.slice(0, -1));
    }

    if (endpoints.length === 0) {
        // we have a UrlMismatch here
        if (!request.endpointUrl?.match(/localhost/i) || OPCUAServer.requestExactEndpointUrl) {
            warningLog("Cannot find suitable endpoints in available endpoints. endpointUri =", request.endpointUrl);
        }
        if (server.isAuditing) {
            server.raiseEvent("AuditUrlMismatchEventType", {
                severity: { dataType: "UInt16", value: AUDIT_SEVERITY_SECURITY_FAILURE },
                endpointUrl: { dataType: DataType.String, value: request.endpointUrl }
            });
        }
        if (OPCUAServer.requestExactEndpointUrl) {
            return { errCode: StatusCodes.BadServiceUnsupported };
        } else {
            urlMatched = false;
            endpoints = server.findMatchingEndpoints(null);
        }
    }
    // ignore restricted endpoints
    endpoints = endpoints.filter((e: EndpointDescription) => !(e as EndpointDescriptionEx).restricted);

    const endpoints_matching_security_mode = endpoints.filter((e: EndpointDescription) => {
        return e.securityMode === channel.securityMode;
    });

    if (endpoints_matching_security_mode.length === 0) {
        return { errCode: StatusCodes.BadSecurityModeRejected };
    }
    const endpoints_matching_security_policy = endpoints_matching_security_mode.filter((e: EndpointDescription) => {
        return e.securityPolicyUri === channel?.securityPolicy;
    });

    if (endpoints_matching_security_policy.length === 0) {
        return { errCode: StatusCodes.BadSecurityPolicyRejected };
    }
    if (endpoints_matching_security_policy.length !== 1) {
        /* c8 ignore next */
        doDebug && debugLog("endpoints_matching_security_policy= ", endpoints_matching_security_policy.length);
    }
    const securityCheck = checkChannelSecurityOnListener(endpoints_matching_security_policy[0], urlMatched, channel);
    if (securityCheck.isNotGood()) {
        warningLog(
            "CreateSession endpointUrl",
            request.endpointUrl,
            "does not identify an endpoint of this channel's listener, and not every URL of this listener accepts",
            MessageSecurityMode[channel.securityMode],
            channel.securityPolicy,
            "=>",
            securityCheck.toString()
        );
        return { errCode: securityCheck };
    }
    return {
        errCode: StatusCodes.Good,
        endpoint: bindSessionEndpoint(
            endpoints_matching_security_policy[0],
            urlMatched,
            endpoints_matching_security_policy,
            channel
        )
    };
}

/** the listener (OPCUAServerEndPoint) the secure channel arrived on, when known */
function channelListener(channel: ServerSecureChannelLayer): EndpointDescriptionEx["_parent"] | undefined {
    const own = channel.getEndpointDescription(
        channel.securityMode,
        fromURI(channel.securityPolicy),
        null
    ) as EndpointDescriptionEx | null;
    return own?._parent;
}

/**
 * The security mode and policy counterpart of {@link bindSessionEndpoint}.
 *
 * Every URL of a listener shares its socket, so the listener accepts a secure
 * channel with any mode and policy that one of its URLs offers. When the
 * CreateSession endpointUrl identifies an endpoint of the channel's own listener,
 * validate_security_endpoint already checked the channel against that URL.
 * Otherwise (unknown URL, or URL of another listener) the channel must use a mode
 * and policy offered by EVERY URL of its listener, the most restrictive common set.
 *
 * Status codes, as for a matched URL: BadSecurityModeRejected when some URL does not
 * offer the channel's security mode at all, else BadSecurityPolicyRejected.
 *
 * Without per-URL differences every URL offers the same set: always Good.
 * @internal
 */
function checkChannelSecurityOnListener(
    chosen: EndpointDescription,
    urlMatched: boolean,
    channel: ServerSecureChannelLayer
): StatusCode {
    const listener = channelListener(channel);
    if (!listener) {
        return StatusCodes.Good;
    }
    if (urlMatched && (chosen as EndpointDescriptionEx)._parent === listener) {
        return StatusCodes.Good;
    }
    const byUrl = new Map<string, EndpointDescription[]>();
    for (const e of listener.endpointDescriptions()) {
        if ((e as EndpointDescriptionEx).restricted) {
            continue;
        }
        const url = (e.endpointUrl || "").toLowerCase();
        byUrl.set(url, [...(byUrl.get(url) || []), e]);
    }
    let result: StatusCode = StatusCodes.Good;
    for (const endpoints of byUrl.values()) {
        const sameMode = endpoints.filter((e) => e.securityMode === channel.securityMode);
        if (sameMode.length === 0) {
            return StatusCodes.BadSecurityModeRejected;
        }
        if (!sameMode.some((e) => e.securityPolicyUri === channel.securityPolicy)) {
            result = StatusCodes.BadSecurityPolicyRejected;
        }
    }
    return result;
}

function userTokenTypesOf(endpoint: EndpointDescription): Set<UserTokenType> {
    return new Set((endpoint.userIdentityTokens || []).map((t) => t.tokenType));
}

/**
 * Choose the EndpointDescription a new Session is bound to, so that the user
 * token types accepted at ActivateSession never depend on a claim the server
 * cannot verify.
 *
 * The endpointUrl of CreateSession is supplied by the Client (OPC 10000-4 5.7.2:
 * "The network address that the Client used to access the Session Endpoint",
 * used "for diagnostics and to determine the set of EndpointDescriptions to
 * return"). Only the listener (TCP socket) the SecureChannel arrived on is a
 * fact. Therefore:
 *
 * - URL matched an endpoint of the channel's own listener: that endpoint is used,
 *   unchanged (its userIdentityTokens are enforced by ActivateSession).
 * - URL matched nothing (fallback), or matched an endpoint of ANOTHER listener:
 *   the accepted token types are limited to the intersection of the token types
 *   of all endpoints of the channel's listener with the same security mode and
 *   policy, i.e. the most restrictive one the client could have reached.
 *
 * When this limitation removes nothing (no per-URL / per-listener differences),
 * the chosen endpoint is returned as is: same object as before this rule existed.
 * Otherwise a copy of it with the filtered userIdentityTokens is returned; its
 * policyIds are kept so that a client that picked the same endpoint still matches.
 *
 * @internal
 */
function bindSessionEndpoint(
    chosen: EndpointDescription,
    urlMatched: boolean,
    candidates: EndpointDescription[],
    channel: ServerSecureChannelLayer
): EndpointDescription {
    const listener = channelListener(channel);
    const chosenOnListener = !listener || (chosen as EndpointDescriptionEx)._parent === listener;
    if (urlMatched && chosenOnListener) {
        return chosen;
    }
    let peers = listener
        ? listener
              .endpointDescriptions()
              .filter(
                  (e) =>
                      !(e as EndpointDescriptionEx).restricted &&
                      e.securityMode === channel.securityMode &&
                      e.securityPolicyUri === channel.securityPolicy
              )
        : candidates;
    if (peers.length === 0) {
        peers = candidates;
    }
    const allowed = userTokenTypesOf(chosen);
    for (const peer of peers) {
        const peerTypes = userTokenTypesOf(peer);
        for (const t of [...allowed]) {
            if (!peerTypes.has(t)) {
                allowed.delete(t);
            }
        }
    }
    const chosenTokens = chosen.userIdentityTokens || [];
    if (chosenTokens.every((t) => allowed.has(t.tokenType))) {
        return chosen;
    }
    warningLog(
        "CreateSession endpointUrl",
        urlMatched ? "belongs to another listener" : "matches no endpoint",
        "of this channel: user token types limited to",
        [...allowed].map((t) => UserTokenType[t]).join(", ") || "(none)"
    );
    const derived = new EndpointDescription({
        endpointUrl: chosen.endpointUrl,
        server: chosen.server,
        serverCertificate: chosen.serverCertificate,
        securityMode: chosen.securityMode,
        securityPolicyUri: chosen.securityPolicyUri,
        userIdentityTokens: chosenTokens.filter((t) => allowed.has(t.tokenType)),
        transportProfileUri: chosen.transportProfileUri,
        securityLevel: chosen.securityLevel
    }) as EndpointDescriptionEx;
    derived._parent = (chosen as EndpointDescriptionEx)._parent;
    derived.restricted = false;
    return derived;
}

/** the operation-level bits of RequestHeader.returnDiagnostics (OPC 10000-4 v1.05.07 §7.33) */
const OPERATION_LEVEL_DIAGNOSTICS = 0x3e0;

/** the operation-level SymbolicId bit of RequestHeader.returnDiagnostics (OPC 10000-4 v1.05.07 §7.32) */
const OPERATION_LEVEL_SYMBOLIC_ID = 0x20;
/** the operation-level LocalizedText bit of RequestHeader.returnDiagnostics (OPC 10000-4 v1.05.07 §7.32) */
const OPERATION_LEVEL_LOCALIZED_TEXT = 0x40;
/** the namespace of the StatusCodes OPC 10000-6 defines: the namespace of a StatusCode's symbolic id */
const OPC_UA_NAMESPACE_URI = "http://opcfoundation.org/UA/";
/** OPC 10000-4 v1.05.07 §7.12: "up to 256 bytes of localized text" */
const MAX_LOCALIZED_TEXT_BYTES = 256;

/** `text` cut to at most `maxBytes` of UTF-8, never in the middle of a character */
function truncateUtf8(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text, "utf8") <= maxBytes) {
        return text;
    }
    let bytes = 0;
    let end = 0;
    for (const char of text) {
        const size = Buffer.byteLength(char, "utf8");
        if (bytes + size > maxBytes) {
            break;
        }
        bytes += size;
        end += char.length;
    }
    return text.slice(0, end);
}

/** the index of `value` in `stringTable`, added when absent: one entry per unique string (OPC 10000-4 v1.05.07 §7.33) */
function stringIndex(stringTable: string[], value: string): number {
    const index = stringTable.indexOf(value);
    return index >= 0 ? index : stringTable.push(value) - 1;
}

/**
 * OPC 10000-4 v1.05.07 §5.12.2: CallResponse.diagnosticInfos, one per result, in the order of the results. Empty unless
 * the Client asked for operation-level diagnostics and at least one result has something to report.
 *
 * Each entry starts from the DiagnosticInfo the method implementation returned. When `stringTable` is given, the
 * fields §7.12 defines as indexes into the ResponseHeader stringTable are filled for every non-Good result, according
 * to the bits the Client asked for (§7.32):
 * - SymbolicId (0x20): `symbolicId` is the symbolic name of the StatusCode, `namespaceURI` the OPC UA namespace it is
 *   defined in;
 * - LocalizedText (0x40): `localizedText` is the method's `statusText` (at most 256 bytes of UTF-8), else the standard
 *   description of the StatusCode; `locale` is the locale of `statusText`, when given.
 * A field the method already set is kept. A Good result gets only what its method returned, or its `statusText`.
 */
export function callResultDiagnosticInfos(
    returnDiagnostics: number,
    results: MethodResult[],
    stringTable?: string[]
): DiagnosticInfo[] {
    if (!(returnDiagnostics & OPERATION_LEVEL_DIAGNOSTICS)) {
        return [];
    }
    const wantSymbolicId = stringTable !== undefined && (returnDiagnostics & OPERATION_LEVEL_SYMBOLIC_ID) !== 0;
    const wantText = stringTable !== undefined && (returnDiagnostics & OPERATION_LEVEL_LOCALIZED_TEXT) !== 0;
    let reported = false;
    const diagnosticInfos = results.map((r) => {
        const diagnosticInfo = new DiagnosticInfo(r.diagnosticInfo ?? {});
        reported = reported || r.diagnosticInfo !== undefined;
        const statusCode = r.statusCode ? coerceStatusCode(r.statusCode) : StatusCodes.Good;
        const notGood = statusCode.isNotGood();
        if (wantSymbolicId && notGood && !(diagnosticInfo.symbolicId >= 0)) {
            diagnosticInfo.symbolicId = stringIndex(stringTable, statusCode.name);
            diagnosticInfo.namespaceURI = stringIndex(stringTable, OPC_UA_NAMESPACE_URI);
            reported = true;
        }
        if (wantText && !(diagnosticInfo.localizedText >= 0)) {
            const statusText = typeof r.statusText === "string" ? { text: r.statusText } : r.statusText;
            const text = statusText?.text || (notGood ? statusCode.description : "");
            if (text) {
                diagnosticInfo.localizedText = stringIndex(stringTable, truncateUtf8(text, MAX_LOCALIZED_TEXT_BYTES));
                if (statusText?.locale) {
                    diagnosticInfo.locale = stringIndex(stringTable, statusText.locale);
                }
                reported = true;
            }
        }
        return diagnosticInfo;
    });
    return reported ? diagnosticInfos : [];
}

export function filterDiagnosticInfo(returnDiagnostics: number, response: CallResponse): void {
    if (RESPONSE_DIAGNOSTICS_MASK_ALL & returnDiagnostics) {
        response.responseHeader.serviceDiagnostics = filterDiagnosticServiceLevel(
            returnDiagnostics,
            response.responseHeader.serviceDiagnostics
        );

        if (response.diagnosticInfos && response.diagnosticInfos.length > 0) {
            response.diagnosticInfos = response.diagnosticInfos.map((d) => filterDiagnosticOperationLevel(returnDiagnostics, d));
        } else {
            response.diagnosticInfos = [];
        }

        if (response.results) {
            for (const entry of response.results) {
                if (entry.inputArgumentDiagnosticInfos && entry.inputArgumentDiagnosticInfos.length > 0) {
                    entry.inputArgumentDiagnosticInfos = entry.inputArgumentDiagnosticInfos.map((d) =>
                        filterDiagnosticOperationLevel(returnDiagnostics, d)
                    );
                } else {
                    entry.inputArgumentDiagnosticInfos = [];
                }
            }
        }
    }
}

export enum RegisterServerMethod {
    HIDDEN = 1, // the server doesn't expose itself to the external world
    MDNS = 2, // the server publish itself to the mDNS Multicast network directly
    LDS = 3 // the server registers itself to the LDS or LDS-ME (Local Discovery Server)
}

export interface OPCUAServerEndpointOptions {
    /**
     * the primary hostname of the endpoint.
     * @default getFullyQualifiedDomainName()
     */
    hostname?: string;
    /**
     * Host IP address or hostname where the TCP server listens for connections.
     * If omitted, defaults to listening on all network interfaces:
     * - Unspecified IPv6 address (::) if IPv6 is available,
     * - Unspecified IPv4 address (0.0.0.0) otherwise.
     * Use this to bind the server to a specific interface or IP.
     *
     * In an `endpoints[]` entry, it applies to that listener only; when the
     * entry has no `host`, the top-level `host` is used (then all interfaces).
     * Binding each listener to its own interface is how two networks get
     * different security settings (see `advertisedEndpoints` for the limits
     * of per-URL settings on a shared listener).
     *
     * note: `hostname` is what endpoint URLs advertise; `host` is where the
     * socket is bound. They are independent.
     */
    host?: string;
    /**
     * the TCP port to listen to.
     * @default 26543
     */
    port?: number;
    /**
     * share the port with other listeners in this process or others (SO_REUSEPORT, Linux): the
     * kernel spreads the incoming connections across them. Used by front threads, which all
     * listen on the same port.
     *
     * In an `endpoints[]` entry, it applies to that listener only; the top-level value is the fallback.
     */
    reusePort?: boolean;
    /**
     * the possible security policies that the server will expose
     * @default  [SecurityPolicy.None, SecurityPolicy.Basic128Rsa15, SecurityPolicy.Basic256Sha256, SecurityPolicy.Aes128_Sha256_RsaOaep, SecurityPolicy.Aes256_Sha256_RsaPss  ]
     */
    securityPolicies?: (SecurityPolicy | SecurityPolicyDefinition)[];
    /**
     * the possible security mode that the server will expose
     * @default [MessageSecurityMode.None, MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt]
     */
    securityModes?: MessageSecurityMode[];
    /**
     * tells if the server default endpoints should allow anonymous connection.
     *
     * When `false`, `UserTokenType.Anonymous` is removed from the advertised
     * user token policies, even if it is listed in `userTokenTypes`.
     * @default true
     */
    allowAnonymous?: boolean;

    /**
     * the user identity token types that the endpoints advertise in their
     * `userIdentityTokens` (UserTokenPolicy) list.
     *
     * The server only accepts, at ActivateSession, a user identity token whose
     * type and policyId match one of the advertised UserTokenPolicies of the
     * endpoint the session was created on: any other token is rejected with
     * `BadIdentityTokenInvalid`. Restricting this list therefore restricts the
     * way users can authenticate, not only what is shown to clients.
     *
     * - `UserTokenType.Anonymous` is removed when `allowAnonymous` is `false`
     *   (`allowAnonymous: false` always wins).
     * - `UserTokenType.IssuedToken` is not supported yet and is ignored.
     * - the resulting list must not be empty, otherwise no client could ever
     *   activate a session: the server constructor throws.
     *
     * Per-URL lists in `advertisedEndpoints` can only restrict this list. They
     * all share this listener's socket, so a client presenting an unknown URL
     * (or the URL of another listener) is limited to the most restrictive list
     * of the listener it is connected to; to enforce a different list for some
     * clients, give them their own listener in `endpoints`.
     *
     * @example a "passwordless" server that only accepts X509 user certificates
     * ```ts
     * userTokenTypes: [UserTokenType.Certificate],
     * allowAnonymous: false
     * ```
     * @default [UserTokenType.Anonymous, UserTokenType.UserName, UserTokenType.Certificate]
     */
    userTokenTypes?: UserTokenType[];

    /**
     * when `true`, the endpoint with `SecurityPolicy.None` also advertises a
     * UserName token policy without any user token security policy
     * (policyId `username_unsecure`): the password is then sent in clear
     * text over an unsecured channel.
     *
     * This is strongly discouraged by OPC 10000-4 and is only meant for
     * legacy clients on trusted, isolated networks. It has no effect when
     * `UserTokenType.UserName` is not in `userTokenTypes` or when
     * `MessageSecurityMode.None` is not in `securityModes`.
     *
     * @default false
     */
    allowUnsecurePassword?: boolean;

    /** alternate hostname  or IP to use */
    alternateHostname?: string | string[];

    /**
     * Additional endpoint URL(s) to advertise.
     *
     * Use when the server is behind Docker port-mapping, a reverse proxy,
     * or a NAT gateway. Each URL is parsed to extract hostname and port.
     * Each entry can be a plain URL string (inherits all security
     * settings from the main endpoint) or an
     * `AdvertisedEndpointConfig` object with per-URL overrides.
     * The server still listens on `port`.
     *
     * @example "opc.tcp://localhost:48481"
     * @example ["opc.tcp://localhost:48481", { url: "opc.tcp://public:4840", securityModes: [MessageSecurityMode.SignAndEncrypt] }]
     */
    advertisedEndpoints?: AdvertisedEndpoint | AdvertisedEndpoint[];

    /**
     *  true, if discovery service on secure channel shall be disabled
     */
    disableDiscovery?: boolean;
}

export interface OPCUAServerOptions extends OPCUABaseServerOptions, OPCUAServerEndpointOptions {
    /**
     * @deprecated
     */
    alternateEndpoints?: OPCUAServerEndpointOptions[];
    endpoints?: OPCUAServerEndpointOptions[];

    /**
     * Reverse Connect (OPC UA Part 6 §7.1.3).
     *
     * When set, the server dials OUTBOUND to each listed client reverse-connect listener and
     * sends a ReverseHello ("RHE"), letting the client establish the SecureChannel over that
     * socket. This is useful when the server sits behind a firewall with no open inbound ports.
     *
     * All fields are optional and, when omitted, the server behaves exactly as before (no
     * outbound dialing).
     */
    reverseConnect?: ReverseConnectOptions;

    /**
     * the server certificate full path filename
     *
     * the certificate should be in PEM format
     */
    certificateFile?: string;
    /**
     * the server private key full path filename
     *
     * This file should contains the private key that has been used to generate
     * the server certificate file.
     *
     * the private key should be in PEM format
     *
     * If the key is encrypted, `serverCertificateManager` must be an
     * `OPCUACertificateManager` constructed with a matching
     * `privateKeyPassphrase` (or `privateKeyProvider`) — otherwise
     * `initialize()` fails closed.
     */
    privateKeyFile?: string;

    /**
     * the default secure token life time in ms.
     */
    defaultSecureTokenLifetime?: number;
    /**
     * the HEL/ACK transaction timeout in ms.
     *
     * Use a large value ( i.e 15000 ms) for slow connections or embedded devices.
     * @default 10000
     */
    timeout?: number;

    /**
     * the maximum number of simultaneous sessions allowed.
     * @default 10
     * @deprecated use serverCapabilities: { maxSessions: } instead

     */
    maxAllowedSessionNumber?: number;

    /**
     * the maximum number authorized simultaneous connections per endpoint
     * @default 10
     */
    maxConnectionsPerEndpoint?: number;

    /**
     * the NodeSet2 documents to load: file paths, and {@link NodesetSource} values for a
     * document that is not a file. A string is a path, as it was in `nodeset_filename`;
     * anything else is a source: a gzip file inflated on the way, an HTTP response, a string of
     * XML. They load in one call, in dependency order whatever the order given, so a source may
     * require a model given as a path and the other way round.
     *
     * When neither `nodesets` nor `nodeset_filename` is given, the standard nodeset is loaded.
     *
     * example:
     *
     * ```javascript
     * import { nodesets, nodesetSourceFromGzipFile, nodesetSourceFromUrl, OPCUAServer } from "node-opcua";
     * const server = new OPCUAServer({
     *     nodesets: [
     *         nodesets.standard,
     *         nodesets.di,
     *         nodesetSourceFromGzipFile("plant_model.xml.gz"),
     *         nodesetSourceFromUrl("https://models.example.com/plant.xml")
     *     ],
     *     nodesetLoaderOptions: { yieldEveryBytes: 1024 * 1024 }
     * });
     * ```
     */
    nodesets?: string | Array<string | NodesetSource>;

    /**
     * the nodeset.xml file(s) to load
     *
     * @deprecated use {@link OPCUAServerOptions.nodesets}: it takes the same file paths, plus
     * {@link NodesetSource} values for a gzip stream, an HTTP response or a string of XML.
     * Renaming the key is the whole migration. Still honoured; entries given here load
     * before those of `nodesets`.
     */
    nodeset_filename?: string[] | string;

    /**
     * how the nodesets load: `yieldEveryBytes` keeps the process responsive while a streamed
     * model loads, `imageStore` replays precompiled images, `permissions` and
     * `accessRestrictions` say what of the declared access policy is applied.
     */
    nodesetLoaderOptions?: NodeSetLoaderOptions;

    /**
     * the server Info
     *
     * this object contains the value that will populate the
     * Root/ObjectS/Server/ServerInfo OPCUA object in the address space.
     */
    serverInfo?: ApplicationDescriptionOptions;
    /*{
          applicationUri?: string;
          productUri?: string;
          applicationName?: LocalizedTextLike | string;
          gatewayServerUri?: string | null;
          discoveryProfileUri?: string | null;
          discoveryUrls?: string[];
      };
  */
    buildInfo?: {
        productName?: string;
        productUri?: string | null; // << should be same as default_server_info.productUri?
        manufacturerName?: string;
        softwareVersion?: string;
        buildNumber?: string;
        buildDate?: Date;
    };

    /**
     *  an object that implements user authentication methods
     */
    userManager?: UserManagerOptions;

    /**
     * how a Session's permission is resolved when neither the target Node nor its namespace
     * declares any RolePermissions:
     *
     *  - `"allow"` (default): grant every permission. This is how node-opcua has always behaved,
     *    and what most address spaces expect, since almost no server declares RolePermissions on
     *    its own Nodes.
     *  - `"deny"` : grant nothing. Fail-closed, for products that drive access entirely from
     *    declared policy. Expect to set DefaultRolePermissions on every namespace, otherwise the
     *    address space becomes unreadable to remote Sessions.
     *
     * This governs remote Sessions only. In-process callers keep every permission regardless.
     * @default "allow"
     */
    unresolvedPermissionPolicy?: UnresolvedPermissionPolicy;

    /** resource Path is a string added at the end of the url such as "/UA/Server" */
    resourcePath?: string;

    /**
     *
     */
    serverCapabilities?: ServerCapabilitiesOptions;
    /**
     * the history store (outbound port) historizing variables write to and read from,
     * installed on the address space at initialize and disposed at shutdown.
     *
     * Use it to back HistoryRead with something else than the default in-memory store,
     * for example a SQLite database or a time-series database:
     *
     * ```ts
     * import { SqliteHistoryStore } from "node-opcua-history-sql";
     * const server = new OPCUAServer({
     *     historyStore: new SqliteHistoryStore({ filename: "history.db" })
     * });
     * ```
     *
     * Variables historized with `installHistoricalDataNode` then read and write through
     * this store instead of keeping their timeline in memory. Leave undefined to keep
     * the in-memory behaviour (or install later with `installHistoryStore`).
     *
     * @see HistoryStore, installHistoryStore
     */
    historyStore?: HistoryStore;
    /**
     * if server shall raise AuditingEvent
     * @default true
     */
    isAuditing?: boolean;

    /**
     * What CreateSessionResponse.serverCertificate carries when the server
     * certificate is CA-issued: `false` sends the leaf certificate only,
     * `true` sends the whole chain (leaf, then its issuers).
     *
     * A client computing the legacy ActivateSession signature (OPC 10000-4
     * §6.1.8) "may use the entire chain passed in ServerCertificate", and some
     * deployed clients do, so the leaf alone is the safer default. The
     * endpoint descriptions and the OpenSecureChannel sender certificate keep
     * the chain either way, and the server accepts a client signature over
     * the leaf or over the chain whichever is chosen.
     *
     * Also settable at runtime: {@link OPCUAServer.sendCertificateChainInCreateSession}.
     * @default false
     */
    sendCertificateChainInCreateSession?: boolean;

    /**
     * the Roles whose Sessions receive Audit Events.
     *
     * OPC 10000-2 v1.05.06 §4.14: "the ability to subscribe for Audit Events is restricted to appropriate users
     * and/or applications". An event MonitoredItem delivers an Event only to a Session that holds
     * ReceiveEvents on its EventType and on its SourceNode (OPC 10000-3 PermissionType bit 11), and
     * at start-up the server rewrites that one bit on AuditEventType and all its subtypes so that
     * these Roles, and only these, hold it. Every other permission the nodesets declare is kept: the
     * types stay browsable and readable by every Session. Opc.Ua.NodeSet2.xml already grants
     * ReceiveEvents on the standard audit types to SecurityAdmin alone, which is the default here.
     *
     * - `[WellKnownRoles.Anonymous]` hands Audit Events to every Session, the behaviour of
     *   node-opcua before ReceiveEvents was enforced.
     * - `null` leaves the RolePermissions exactly as the loaded nodesets declare them.
     *
     * A subtype created after start-up (Namespace.addEventType) is not covered and needs
     * RolePermissions of its own.
     *
     * @default [WellKnownRoles.SecurityAdmin]
     */
    auditEventRoles?: RoleIdLike[] | null;

    /**
     * OPC UA Part 4 §5.13.7 (TransferSubscriptions) rules that a Subscription created by an anonymous
     * session may only be transferred to another session when the SecureChannel MessageSecurityMode is
     * Sign or SignAndEncrypt and the client certificate's ApplicationUri is the one of the original
     * session. The conformant behaviour is the default: with `false`, an anonymous transfer over a
     * `MessageSecurityMode.None` channel is refused with `Bad_UserAccessDenied` (the CTT 1.05 script
     * "Subscription Transfer / Err-017" checks exactly this).
     *
     * Set it to `true` to relax the rule and accept anonymous-to-anonymous transfers over an unsecured
     * channel, the behaviour of node-opcua before 2.183.0. The relaxation only affects anonymous
     * sessions: the cross-user ownership check (a transfer is refused unless the destination session
     * operates on behalf of the same user as the subscription owner) is always enforced.
     * @default false
     */
    allowAnonymousSubscriptionTransferOnUnsecuredChannel?: boolean;
    /**
     * a namespace of its own for the nodes the server creates while it runs: Sessions (their NodeId,
     * object and diagnostics) and the diagnostics of Subscriptions, kept apart from the server's own
     * namespace (1), where they go when this is not given. Registered when the server initializes.
     */
    diagnosticsNamespaceUri?: string;

    /**
     * strategy used by the server to declare itself to a discovery server
     *
     * - HIDDEN: the server doesn't expose itself to the external world
     * - MDNS: the server publish itself to the mDNS Multicast network directly
     * - LDS: the server registers itself to the LDS or LDS-ME (Local Discovery Server)
     *
     *  @default    .HIDDEN - by default the server
     *            will not register itself to the local discovery server
     *
     */
    registerServerMethod?: RegisterServerMethod;
    /**
     *
     * @default "opc.tcp://localhost:4840"]
     */
    discoveryServerEndpointUrl?: string;
    /**
     *
     *  supported server capabilities for the Multicast (mDNS)
     *  @default ["NA"]
     *  the possible values are any of node-opcua-discovery.serverCapabilities)
     *
     */
    capabilitiesForMDNS?: string[];

    /**
     * user Certificate Manager
     * this certificate manager holds the X509 certificates used
     * by client that uses X509 certificate token to impersonate a user
     */
    userCertificateManager?: OPCUACertificateManager;
    /**
     * Server Certificate Manager
     *
     * this certificate manager will be used by the server to access
     * and store certificates from the connecting clients
     */
    serverCertificateManager?: OPCUACertificateManager;

    /**
     *
     */
    onCreateMonitoredItem?: CreateMonitoredItemHook;
    onDeleteMonitoredItem?: DeleteMonitoredItemHook;

    /**
     * skipOwnNamespace to true, if you don't want the server to create
     * a dedicated namespace for its own (namespace=1).
     * Use this flag if you intend to load the server own namespace
     * from an external source.
     * @default false
     */
    skipOwnNamespace?: boolean;

    /**
     * a compact address space next to the node objects: the namespaces registered with
     * server.engine.registerCompactNamespace() live there, in typed columns, and the Read,
     * Write, Browse and TranslateBrowsePaths services answer them from there. It is loaded
     * with the same nodesets as the node objects, so that a compact node can hang under the
     * Objects folder. Subscriptions do not reach those nodes yet. The options of the store
     * (`{ shared: true }` for a store front threads read) may be given instead of true.
     *
     * Experimental: off by default, and the API can change. The server logs a warning at start
     * when it is on. See EXPERIMENTAL.md for what the status means, and SECURITY.md for how a
     * report is handled.
     *
     * @experimental
     */
    compactAddressSpace?: boolean | StoreAddressSpaceOptions;
    transportSettings?: IServerTransportSettings;
}

const g_requestExactEndpointUrl = !!process.env.NODEOPCUA_SERVER_REQUEST_EXACT_ENDPOINT_URL;
export interface OPCUAServerEvents {
    /** event raised when a new session is created */
    create_session: [session: ServerSession];
    /** event raised when a session is activated */
    session_activated: [session: ServerSession, userIdentityToken: UserIdentityToken];
    /** event raised when a session is closed */
    session_closed: [session: ServerSession, deleteSubscriptions: boolean];
    /** event raised after the server address space has been initialized */
    post_initialize: [];
    /**
     * emitted when the server is trying to register with the LDS
     * but the connection has failed (backoff signal)
     */
    serverRegistrationPending: [];
    /** event raised when server has been successfully registered on the LDS */
    serverRegistered: [];
    /** event raised when server registration has been successfully renewed on the LDS */
    serverRegistrationRenewed: [];
    /** event raised when server has been successfully unregistered from the LDS */
    serverUnregistered: [];
    /** event raised after the server has raised an OPCUA event toward a client */
    event: [eventData: unknown];
    /**
     * event raised when the server receives a request from a connected client.
     * Useful for trace/diagnostics.
     */
    request: [request: Request, channel: ServerSecureChannelLayer];
    /**
     * event raised when the server sends a response to a connected client.
     * Useful for trace/diagnostics.
     */
    response: [response: Response, channel: ServerSecureChannelLayer];
    /**
     * event raised when a new secure channel transport is initialized (HEL/ACK complete).
     * Note: securityPolicy and securityMode are NOT yet established at this point.
     * Use "channelSecured" for post-handshake notifications.
     */
    newChannel: [channel: ServerSecureChannelLayer, endpoint: OPCUAServerEndPoint];
    /**
     * event raised when a secure channel has completed the OpenSecureChannel handshake.
     * At this point securityPolicy, securityMode, and clientCertificate are available.
     */
    channelSecured: [channel: ServerSecureChannelLayer, endpoint: OPCUAServerEndPoint];
    /** event raised when a secure channel is closed */
    closeChannel: [channel: ServerSecureChannelLayer, endpoint: OPCUAServerEndPoint];
    /**
     * event raised when the server refused a TCP connection from a client
     * (for instance because too many connections)
     */
    connectionRefused: [socketData: ISocketData, endpoint: OPCUAServerEndPoint];
    /**
     * event raised when an OpenSecureChannel has failed,
     * e.g. invalid certificate or malformed message
     */
    openSecureChannelFailure: [socketData: ISocketData, channelData: IChannelData, endpoint: OPCUAServerEndPoint];
    /**
     * event raised when a client sends an OpenSecureChannelRequest (Issue or Renew),
     * before the server processes it. The request is decoded: SecurityMode, RequestType,
     * RequestedLifetime and ClientNonce.
     */
    openSecureChannelRequest: [request: OpenSecureChannelRequest, channel: ServerSecureChannelLayer];
    /**
     * event raised when the server answers an OpenSecureChannelRequest: the
     * OpenSecureChannelResponse, or the ServiceFault that refuses the channel.
     */
    openSecureChannelResponse: [response: Response, channel: ServerSecureChannelLayer];
    /**
     * event raised when the server refuses the certificate of a client during OpenSecureChannel.
     * certificate is the sender certificate chain as received (null when the client sent none).
     * The channel is closed after the refusal.
     */
    certificateRefused: [
        statusCode: StatusCode,
        certificate: Buffer | null,
        channel: ServerSecureChannelLayer,
        endpoint: OPCUAServerEndPoint
    ];
    /**
     * event raised after a client has renewed the security token of a secure channel
     * (OpenSecureChannel with requestType Renew). Not raised when the channel is first opened.
     */
    securityTokenRenewed: [securityToken: ChannelSecurityToken, channel: ServerSecureChannelLayer, endpoint: OPCUAServerEndPoint];
}

/**
 * The OPC UA server.
 *
 * `OPCUAServer` creates an OPC UA server that exposes an address space
 * to connected clients. It handles secure channel management, session
 * lifecycle, subscriptions, and the full OPC UA service set.
 *
 * @example
 * ```typescript
 * import { OPCUAServer, DataType, Variant } from "node-opcua";
 *
 * const server = new OPCUAServer({ port: 26543 });
 * await server.initialize();
 *
 * const addressSpace = server.engine.addressSpace!;
 * const namespace = addressSpace.getOwnNamespace();
 * const myVariable = namespace.addVariable({
 *     browseName: "Temperature",
 *     componentOf: addressSpace.rootFolder.objects,
 *     dataType: DataType.Double,
 * });
 * myVariable.setValueFromSource(
 *     new Variant({ dataType: DataType.Double, value: 22.5 })
 * );
 *
 * await server.start();
 * console.log("Server listening on",
 *     server.getEndpointUrl());
 *
 * // ... later ...
 * await server.shutdown();
 * ```
 */
/**
 * The services of an OPC UA server over an engine: the ServerEngine of this thread for an OPCUAServer, or one
 * that forwards to an engine elsewhere. What the services ask of the engine is IServerEngineForServer.
 * The static settings (OPCUAServer.defaultShutdownTimeout, ...) are read from OPCUAServer, where users set them.
 */
export abstract class OPCUAServerCore<
    E extends IServerEngineForServer = IServerEngineForServer
> extends OPCUABaseServer<OPCUAServerEvents> {
    public engine!: E;
    public registerServerMethod: RegisterServerMethod;
    public discoveryServerEndpointUrl!: string;
    public registerServerManager?: IRegisterServerManager;
    public capabilitiesForMDNS: string[];
    public userCertificateManager: OPCUACertificateManager;
    /** Reverse Connect driver, created only when `options.reverseConnect` is provided. @internal */
    #reverseConnectManager?: ReverseConnectManager;
    /** Set once shutdown() has been requested; lets repeated/concurrent calls share one outcome instead of racing. @internal */
    #shutdownPromise?: Promise<void>;

    public toJSON(): Record<string, unknown> {
        return {
            serverInfo: this.serverInfo,
            buildInfo: this.buildInfo,
            state: this.engine ? this.getServerState() : "uninitialized",
            endpoints: this.endpoints.map((e) => e.toJSON()),
            currentSessionCount: this.currentSessionCount,
            initialized: this.initialized
        };
    }

    public toString(): string {
        return `OPCUAServer(endpoints=${this.endpoints.map((e) => e.toString()).join(",")})`;
    }

    public [Symbol.for("nodejs.util.inspect.custom")](): string {
        return this.toString();
    }
    /**
     * total number of bytes written  by the server since startup
     */
    public get bytesWritten(): number {
        return this.endpoints.reduce((accumulated: number, endpoint: OPCUAServerEndPoint) => {
            return accumulated + endpoint.bytesWritten;
        }, 0);
    }

    /**
     * total number of bytes read  by the server since startup
     */
    public get bytesRead(): number {
        return this.endpoints.reduce((accumulated: number, endpoint: OPCUAServerEndPoint) => {
            return accumulated + endpoint.bytesRead;
        }, 0);
    }

    /**
     * Number of transactions processed by the server since startup
     */
    public get transactionsCount(): number {
        return this.endpoints.reduce((accumulated: number, endpoint: OPCUAServerEndPoint) => {
            return accumulated + endpoint.transactionsCount;
        }, 0);
    }

    /**
     * The server build info
     */
    public get buildInfo(): BuildInfo {
        return this.engine.buildInfo;
    }

    /**
     * the number of connected channel on all existing end points
     */
    public get currentChannelCount(): number {
        // TODO : move to base
        return this.endpoints.reduce((currentValue: number, endPoint: OPCUAServerEndPoint) => {
            return currentValue + endPoint.currentChannelCount;
        }, 0);
    }

    /**
     * The number of active subscriptions from all sessions
     */
    public get currentSubscriptionCount(): number {
        return this.engine ? this.engine.currentSubscriptionCount : 0;
    }

    /**
     * the number of session activation requests that have been rejected
     */
    public get rejectedSessionCount(): number {
        return this.engine ? this.engine.rejectedSessionCount : 0;
    }

    /**
     * the number of request that have been rejected
     */
    public get rejectedRequestsCount(): number {
        return this.engine ? this.engine.rejectedRequestsCount : 0;
    }

    /**
     * the number of sessions that have been aborted
     */
    public get sessionAbortCount(): number {
        return this.engine ? this.engine.sessionAbortCount : 0;
    }

    /**
     * the publishing interval count
     */
    public get publishingIntervalCount(): number {
        return this.engine ? this.engine.publishingIntervalCount : 0;
    }

    /**
     * the number of sessions currently active
     */
    public get currentSessionCount(): number {
        return this.engine ? this.engine.currentSessionCount : 0;
    }

    /**
     * true if the server has been initialized
     *
     */
    public get initialized(): boolean {
        return this.engine && this.engine.addressSpace !== null;
    }

    /**
     * is the server auditing ?
     */
    public get isAuditing(): boolean {
        return this.engine ? this.engine.isAuditing : false;
    }

    /**
     * Set the current server state.
     *
     * Updates both the internal state and the
     * `Server.ServerStatus.State` variable in the
     * address space so that OPC UA reads reflect the
     * new state immediately.
     */
    public setServerState(serverState: ServerState): void {
        this.engine.setServerState(serverState);
    }

    /**
     * Read the current `ServerState` from the
     * internal server status.
     */
    public getServerState(): ServerState {
        return this.engine.getServerState();
    }

    /**
     * Set or clear a temporary role-policy override.
     *
     * When set, the override's `getUserRoles(username)`
     * is called **before** the default `userManager`.
     * Returning a `NodeId[]` overrides the roles;
     * returning `null` falls through to the default.
     *
     * Call with `null` to remove the override and
     * restore default behavior.
     */
    public setRolePolicyOverride(override: IRolePolicyOverride | null): void {
        (this as unknown as IServerBase).rolePolicyOverride = override;
    }

    /**
     * Set `ServerConfiguration.InApplicationSetup` in
     * the address space.
     *
     * Indicates whether the server is in its initial
     * application setup phase (e.g. awaiting GDS
     * provisioning).
     */
    public setInApplicationSetup(value: boolean): void {
        this.engine.setInApplicationSetup(value);
    }

    /**
     * Read the current value of
     * `ServerConfiguration.InApplicationSetup`.
     */
    public getInApplicationSetup(): boolean {
        return this.engine.getInApplicationSetup();
    }

    /**
     * Collect additional hostnames for the self-signed certificate SAN.
     *
     * Merges hostnames from `alternateHostname` and parsed
     * `advertisedEndpoints` URLs so the certificate covers all
     * configured addresses.
     *
     * IP literals (v4/v6) are **excluded** — they are handled by
     * `getConfiguredIPs()` and placed in the SAN `iPAddress` entries.
     *
     * @internal
     */
    public override getConfiguredHostnames(): string[] {
        return this._collectAlternateValues().hostnames;
    }

    /**
     * Collect additional IP addresses for the self-signed certificate SAN.
     *
     * Merges IP literals from `alternateHostname` and parsed
     * `advertisedEndpoints` URLs so the certificate covers all
     * configured IP addresses.
     *
     * @internal
     */
    public override getConfiguredIPs(): string[] {
        return this._collectAlternateValues().ips;
    }

    /**
     * Classify all values from `alternateHostname` and
     * `advertisedEndpoints` into hostnames vs IP addresses using
     * `isIPAddress()` (wraps `net.isIP()`).
     */
    private _collectAlternateValues(): { hostnames: string[]; ips: string[] } {
        const hostnames: string[] = [];
        const ips: string[] = [];

        // alternateHostname
        const alt = this.options.alternateHostname;
        if (alt) {
            const altArray = Array.isArray(alt) ? alt : [alt];
            for (const value of altArray) {
                if (isIPAddress(value)) {
                    ips.push(value);
                } else {
                    hostnames.push(value);
                }
            }
        }

        // advertisedEndpoints — normalize to AdvertisedEndpointConfig[]
        const advList = normalizeAdvertisedEndpoints(this.options.advertisedEndpoints);
        for (const config of advList) {
            const { hostname: rawHostname } = parseOpcTcpUrl(config.url);
            // URL keeps the brackets around an IPv6 literal
            const hostname = rawHostname.startsWith("[") && rawHostname.endsWith("]") ? rawHostname.slice(1, -1) : rawHostname;
            if (isIPAddress(hostname)) {
                ips.push(hostname);
            } else {
                hostnames.push(hostname);
            }
        }

        return { hostnames, ips };
    }

    /**
     * the maximum number of concurrent sessions allowed on the server
     */
    public get maxAllowedSessionNumber(): number {
        return this.engine.serverCapabilities.maxSessions;
    }

    /**
     * the maximum number for concurrent connection per end point
     */
    public maxConnectionsPerEndpoint: number;

    /**
     * false if anonymous connection are not allowed
     */
    public allowAnonymous = false;

    /**
     * the user manager
     */
    public userManager: UAUserManagerBase;

    /**
     * Additional role resolvers (OPC 10000-18 §4.4).
     * Packages like node-opcua-role-set-server push resolvers here.
     */
    public roleResolvers: IRoleResolver[] = [];

    #unresolvedPermissionPolicy: UnresolvedPermissionPolicy = "allow";

    /**
     * how a remote Session's permission is resolved when no RolePermissions apply. A change also
     * reaches the engine, so that the compact address space applies the same policy.
     * @default "allow"
     * @see OPCUAServerOptions.unresolvedPermissionPolicy
     */
    public get unresolvedPermissionPolicy(): UnresolvedPermissionPolicy {
        return this.#unresolvedPermissionPolicy;
    }
    public set unresolvedPermissionPolicy(policy: UnresolvedPermissionPolicy) {
        this.#unresolvedPermissionPolicy = policy;
        // a ServerEngine holds the compact address space; an engine in another thread
        // (RemoteEngine) takes the policy from FrontThreadEngineOptions instead
        const engine = this.engine as Partial<Pick<ServerEngine, "unresolvedPermissionPolicy">> | undefined;
        if (engine && "unresolvedPermissionPolicy" in engine) {
            engine.unresolvedPermissionPolicy = policy;
        }
    }

    /**
     * true: CreateSessionResponse.serverCertificate carries the whole chain;
     * false: the leaf certificate only. Read at each CreateSession.
     * @see OPCUAServerOptions.sendCertificateChainInCreateSession
     */
    public sendCertificateChainInCreateSession: boolean;

    public readonly options: OPCUAServerOptions;

    private objectFactory?: Factory;

    private _delayInit?: () => Promise<void>;

    constructor(options?: OPCUAServerOptions) {
        super(options);

        this.allowAnonymous = false;
        options = options || {};

        this.options = options;

        if (options.maxAllowedSessionNumber !== undefined) {
            warningLog(
                "[NODE-OPCUA-W21] maxAllowedSessionNumber property is now deprecated , please use serverCapabilities.maxSessions instead"
            );
            options.serverCapabilities = options.serverCapabilities || {};
            options.serverCapabilities.maxSessions = options.maxAllowedSessionNumber;
        }
        // adjust securityPolicies if any
        // (a policy that the application defined becomes its SecurityPolicy value, and must be available)
        for (const endpointOptions of [options, ...(options.endpoints || []), ...(options.alternateEndpoints || [])]) {
            if (endpointOptions.securityPolicies) {
                endpointOptions.securityPolicies = endpointOptions.securityPolicies.map(coerceSecurityPolicy);
                for (const securityPolicy of endpointOptions.securityPolicies as SecurityPolicy[]) {
                    assertSecurityPolicyIsAvailable(securityPolicy);
                }
            }
        }

        /**
         * @property maxConnectionsPerEndpoint
         */
        this.maxConnectionsPerEndpoint = options.maxConnectionsPerEndpoint || default_maxConnectionsPerEndpoint;

        this.sendCertificateChainInCreateSession = !!options.sendCertificateChainInCreateSession;

        // build Info
        const buildInfo: BuildInfoOptions = {
            ...default_build_info,
            ...options.buildInfo
        };

        // repair product name
        buildInfo.productUri = buildInfo.productUri || this.serverInfo.productUri;
        this.serverInfo.productUri = this.serverInfo.productUri || buildInfo.productUri;

        this.userManager = makeUserManager(options.userManager);

        this.unresolvedPermissionPolicy = options.unresolvedPermissionPolicy ?? "allow";

        options.allowAnonymous = options.allowAnonymous === undefined ? true : !!options.allowAnonymous;
        /**
         * @property allowAnonymous
         */
        this.allowAnonymous = options.allowAnonymous;

        // fail fast: a userTokenTypes list that leaves no usable token policy would
        // only be detected in initialize(), when the endpoints are created
        if (!options.endpoints) {
            resolveUserTokenTypes(options.userTokenTypes, options.allowAnonymous, { silent: true });
        }
        for (const endpointOptions of [...(options.endpoints || []), ...(options.alternateEndpoints || [])]) {
            const endpointAllowAnonymous = endpointOptions.allowAnonymous === undefined ? true : !!endpointOptions.allowAnonymous;
            resolveUserTokenTypes(endpointOptions.userTokenTypes, endpointAllowAnonymous, { silent: true });
        }

        this.discoveryServerEndpointUrl = options.discoveryServerEndpointUrl || "opc.tcp://%FQDN%:4840";
        assert(typeof this.discoveryServerEndpointUrl === "string");

        this.serverInfo.applicationType =
            options.serverInfo?.applicationType === undefined ? ApplicationType.Server : options.serverInfo.applicationType;

        this.capabilitiesForMDNS = options.capabilitiesForMDNS || ["NA"];
        this.registerServerMethod = options.registerServerMethod || RegisterServerMethod.HIDDEN;
        _installRegisterServerManager(this);

        if (!options.userCertificateManager) {
            this.userCertificateManager = getDefaultCertificateManager("UserPKI");
        } else {
            this.userCertificateManager = options.userCertificateManager;
        }

        // note: we need to delay initialization of endpoint as certain resources
        // such as %FQDN% might not be ready yet at this stage
        this._delayInit = async () => {
            /* c8 ignore start */
            if (!options) {
                throw new Error("Internal Error");
            }
            /* c8 ignore stop */
            // to check => this.serverInfo.applicationName = this.serverInfo.productName || buildInfo.productName;

            // note: applicationUri is handled in a special way
            this.engine = this.createEngine({
                applicationUri: () => this.serverInfo.applicationUri || "",
                buildInfo,
                isAuditing: options.isAuditing,
                allowAnonymousSubscriptionTransferOnUnsecuredChannel: options.allowAnonymousSubscriptionTransferOnUnsecuredChannel,
                // the current value: it may have changed since the constructor
                unresolvedPermissionPolicy: this.unresolvedPermissionPolicy,
                diagnosticsNamespaceUri: options.diagnosticsNamespaceUri,
                serverCapabilities: options.serverCapabilities,

                serverConfiguration: {
                    serverCapabilities: () => {
                        return this.capabilitiesForMDNS || ["NA"];
                    },
                    supportedPrivateKeyFormat: ["PEM"],
                    applicationType: () => this.serverInfo.applicationType,
                    applicationUri: () => this.serverInfo.applicationUri || "",
                    productUri: () => this.serverInfo.productUri || "",
                    // hasSecureElement: () => false,
                    multicastDnsEnabled: () => this.registerServerMethod === RegisterServerMethod.MDNS
                }
            });

            this.objectFactory = new Factory(this.engine);

            const endpointDefinitions: OPCUAServerEndpointOptions[] = [
                ...(options.endpoints || []),
                ...(options.alternateEndpoints || [])
            ];

            const hostname = getFullyQualifiedDomainName();
            endpointDefinitions.forEach((endpointDefinition) => {
                endpointDefinition.port = endpointDefinition.port === undefined ? 26543 : endpointDefinition.port;
                endpointDefinition.hostname = endpointDefinition.hostname || hostname;
            });

            if (!options.endpoints) {
                endpointDefinitions.push({
                    port: options.port === undefined ? 26543 : options.port,
                    hostname: options.hostname || hostname,
                    host: options.host,
                    allowAnonymous: options.allowAnonymous,
                    userTokenTypes: options.userTokenTypes,
                    allowUnsecurePassword: options.allowUnsecurePassword,
                    alternateHostname: options.alternateHostname,
                    advertisedEndpoints: options.advertisedEndpoints,
                    disableDiscovery: options.disableDiscovery,
                    securityModes: options.securityModes,
                    securityPolicies: options.securityPolicies
                });
            }
            // todo  should self.serverInfo.productUri  match self.engine.buildInfo.productUri ?
            for (const endpointOptions of endpointDefinitions) {
                const endPoint = this.createEndpointDescriptions(options, endpointOptions);
                this.endpoints.push(endPoint);
                endPoint.on("message", (message: Message, channel: ServerSecureChannelLayer) => {
                    this.on_request(message, channel);
                });
                endPoint.leanRequestHandler = this.leanRequestHandler();

                // endPoint.on("error", (err: Error) => {
                //     errorLog("OPCUAServer endpoint error", err);
                //     // set serverState to ServerState.Failed;
                //     this.engine.setServerState(ServerState.Failed);
                //     this.shutdown(() => {
                //         /* empty */
                //     });
                // });
            }
        };
    }

    /**
     * Initialize the server by installing default node set.
     *
     * and instruct the server to listen to its endpoints.
     *
     * ```javascript
     * const server = new OPCUAServer();
     * await server.initialize();
     *
     * // default server namespace is now initialized
     * // it is a good time to create life instance objects
     * const namespace = server.engine.addressSpace.getOwnNamespace();
     * namespace.addObject({
     *     browseName: "SomeObject",
     *     organizedBy: server.engine.addressSpace.rootFolder.objects
     * });
     *
     * // the addressSpace is now complete
     * // let's now start listening to clients
     * await server.start();
     * ```
     */
    public initialize(): Promise<void>;
    public initialize(done: () => void): void;
    public initialize(...args: [((err?: Error) => void)?]): Promise<void> | void {
        const done = args[0] as (err?: Error) => void;
        assert(!this.initialized, "server is already initialized"); // already initialized ?

        this._preInitTask.push(async () => {
            /* c8 ignore start */
            if (this._delayInit) {
                await this._delayInit();
                this._delayInit = undefined;
            }
            /* c8 ignore stop */
        });

        this.performPreInitialization()
            .then(() => {
                OPCUAServer.registry.register(this);
                this.engine.initialize(this.options, (err?: Error | null) => {
                    if (err) {
                        done(err);
                        return;
                    }
                    const failure = this.afterEngineInitialized();
                    if (failure) {
                        done(failure);
                        return;
                    }
                    setImmediate(() => {
                        this.emit("post_initialize");
                        done();
                    });
                });
            })
            .catch((err) => {
                done(err);
            });
    }

    /** gives a monitored item its sampling function, as the items of the subscriptions the server creates get it */
    protected prepareSamplingOf(context: ISessionContext, monitoredItem: MonitoredItem): void {
        prepareMonitoredItem(context, this.engine.nodeFinder, monitoredItem);
    }

    /** false once the engine is gone (shutdown): its address space, where monitored items find their nodes */
    protected engineServesSubscriptions(): boolean {
        return !!this.engine.addressSpace;
    }

    /** what the server installs in the address space of its engine once loaded; an error if it cannot */
    protected afterEngineInitialized(): Error | null {
        if (!this.engine.addressSpace) {
            return new Error("no addressSpace");
        }
        bindRoleSet(this.userManager, this.engine.addressSpace);
        ensurePublishSubscribeIsBrowsable(this.engine.addressSpace);
        return null;
    }

    /**
     * Initiate the server by starting all its endpoints
     */
    public start(): Promise<void>;
    public start(done: () => void): void;
    public start(...args: [((err?: Error) => void)?]): Promise<void> | void {
        const callback = args[0];
        if (callback) {
            return super.start(callback);
        }
        return super.start();
    }
    /**
     * Initiate the server by starting all its endpoints
     * @private
     */
    public async startAsync(): Promise<void> {
        await extractFullyQualifiedDomainName();

        if (!this.initialized) {
            await this.initialize();
        }

        // a fresh start attempt invalidates whatever shutdown() concluded last time
        // (including a no-op from a previous failed start), so shutdown() runs for
        // real again if this attempt also needs to tear things down.
        this.#shutdownPromise = undefined;

        await this.#preExtractDataTypes();

        try {
            await super.startAsync();
        } catch (err) {
            await this.shutdown();
            throw err;
        }

        // we start the registration process asynchronously
        // as we want to make server immediately available
        this.registerServerManager?.start().catch(() => {
            /* empty */
        });

        // start dialing out to any configured reverse-connect clients (OPC UA Part 6 §7.1.3)
        if (this.options.reverseConnect?.connections?.length) {
            this.#reverseConnectManager = new ReverseConnectManager(
                {
                    getDialEndpoint: () => this.endpoints[0],
                    getServerUri: () => this.serverInfo.applicationUri || "",
                    getEndpointUrl: () => this.getEndpointUrl()
                },
                this.options.reverseConnect
            );
            this.#reverseConnectManager.start();
        }
    }

    /**
     * Extract the address space data types now, while no client is connected.
     *
     * The Call and Write services need an ExtraDataTypeManager and build it lazily, the first
     * time one of them is served (`AddressSpaceAccessor#call` / `#write`). That walk goes
     * through a PseudoSession, whose browse defers every batch by one `setImmediate`, so it
     * costs a few hundred event loop turns - about 100 ms on an idle server, and nothing at
     * all once it has run. On a server that is already sampling thousands of monitored items
     * a single turn costs tens of milliseconds, and the same walk takes 20 to 60 s: the first
     * Call a client makes times out, every later one answers in milliseconds. That is how CTT
     * "Base Info ResendData Method 001" failed - not in ResendData, which needs ~100 ms, but
     * in the extraction its Call was the first to pay for.
     *
     * Paying it here costs the same work at a moment when nothing competes for the loop.
     * A failure is not fatal: the lazy path is still there and will report it per request.
     */
    async #preExtractDataTypes(): Promise<void> {
        if (!this.engine.addressSpace) {
            return;
        }
        try {
            await ensureDatatypeExtracted(this.engine.addressSpace);
        } catch (err) {
            warningLog("OPCUAServer: data type extraction failed at startup: ", (err as Error).message);
        }
    }

    /**
     * shutdown all server endpoints
     * @param  timeout the timeout (in ms) before the server is actually shutdown
     *
     * @example
     *
     * ```javascript
     *    // shutdown immediately
     *    server.shutdown(function(err) {
     *    });
     * ```
     * ```ts
     *   // in typescript with promises
     *   server.shutdown(10000).then(()=>{
     *      console.log("Server has shutdown");
     *   });
     * ```
     * ```javascript
     *    // shutdown within 10 seconds
     *    server.engine.shutdownReason = coerceLocalizedText("Shutdown for maintenance");
     *    server.shutdown(10000,function(err) {
     *    });
     *   ```
     */
    public shutdown(timeout?: number): Promise<void>;
    public shutdown(callback: (err?: Error) => void): void;
    public shutdown(timeout: number, callback: (err?: Error) => void): void;
    public shutdown(...args: [number | ((err?: Error) => void) | undefined, ...((err?: Error) => void)[]]): Promise<void> | void {
        const timeout = args.length === 1 ? OPCUAServer.defaultShutdownTimeout : (args[0] as number);
        const callback = (args.length === 1 ? args[0] : args[1]) as (err?: Error) => void;
        assert(typeof callback === "function");
        /* c8 ignore next */
        doDebug && debugLog("OPCUAServer#shutdown (timeout = ", timeout, ")");

        // A shutdown already requested for this start cycle - in progress, or done -
        // is not restarted: every caller (including one racing in mid-teardown) shares
        // that same outcome instead of tearing the server down a second time.
        if (this.#shutdownPromise) {
            this.#shutdownPromise.then(() => callback()).catch((err: Error) => callback(err));
            return;
        }

        /* c8 ignore start */
        if (!this.engine?.isStarted()) {
            // server was never started, already shut down, or cleaned itself up after
            // a failed start: shutting down a server that isn't running already gets
            // us to the state the caller wants, so this is a no-op, not an error.
            return callback();
        }
        /* c8 ignore stop */

        this.#shutdownPromise = new Promise<void>((resolve, reject) => {
            // stop dialing reverse-connect clients before endpoints are torn down, so no new
            // channel is created mid-shutdown and pending outbound sockets are destroyed.
            this.#reverseConnectManager?.stop();
            this.#reverseConnectManager = undefined;

            this.userCertificateManager.dispose();

            this.engine.setServerState(ServerState.Shutdown);

            const shutdownTime = new Date(Date.now() + timeout);
            this.engine.setShutdownTime(shutdownTime);

            /* c8 ignore next */
            doDebug && debugLog("OPCUAServer is now un-registering itself from  the discovery server ", this.buildInfo);
            if (!this.registerServerManager) {
                reject(new Error("invalid register server manager"));
                return;
            }
            this.registerServerManager
                .stop()
                .then(() => {
                    /* c8 ignore next */
                    doDebug && debugLog("OPCUAServer unregistered from discovery server successfully");
                })
                .catch((err) => {
                    /* c8 ignore next */
                    doDebug && debugLog("OPCUAServer unregistered from discovery server with err: ", err.message);
                })
                .finally(() => {
                    setTimeout(async () => {
                        await this.engine.shutdown();

                        /* c8 ignore next */
                        doDebug && debugLog("OPCUAServer#shutdown: started");
                        OPCUABaseServer.prototype.shutdown.call(this, (err1?: Error | null) => {
                            /* c8 ignore next */
                            doDebug && debugLog("OPCUAServer#shutdown: completed");

                            this.dispose();
                            if (err1) {
                                reject(err1);
                            } else {
                                resolve();
                            }
                        });
                    }, timeout);
                });
        });

        this.#shutdownPromise.then(() => callback()).catch((err: Error) => callback(err));
    }

    public dispose(): void {
        for (const endpoint of this.endpoints) {
            endpoint.dispose();
        }
        this.endpoints = [];

        this.removeAllListeners();

        if (this.registerServerManager) {
            this.registerServerManager.dispose();
            this.registerServerManager = undefined;
        }
        OPCUAServer.registry.unregister(this);

        /* c8 ignore start */
        if (this.engine) {
            this.engine.dispose();
        }
        /* c8 ignore stop */
    }

    public raiseEvent(eventType: "AuditSessionEventType", options: RaiseEventAuditSessionEventData): void;
    public raiseEvent(eventType: "AuditCreateSessionEventType", options: RaiseEventAuditCreateSessionEventData): void;
    public raiseEvent(eventType: "AuditActivateSessionEventType", options: RaiseEventAuditActivateSessionEventData): void;
    public raiseEvent(eventType: "AuditCreateSessionEventType", options: RaiseEventData): void;
    public raiseEvent(eventType: "AuditConditionCommentEventType", options: RaiseEventAuditConditionCommentEventData): void;
    public raiseEvent(eventType: "AuditUrlMismatchEventType", options: RaiseEventAuditUrlMismatchEventTypeData): void;
    public raiseEvent(eventType: "TransitionEventType", options: RaiseEventTransitionEventData): void;
    public raiseEvent(eventType: "AuditCertificateInvalidEventType", options: RaiseAuditCertificateInvalidEventData): void;
    public raiseEvent(eventType: "AuditCertificateExpiredEventType", options: RaiseAuditCertificateExpiredEventData): void;
    public raiseEvent(eventType: "AuditCertificateUntrustedEventType", options: RaiseAuditCertificateUntrustedEventData): void;
    public raiseEvent(eventType: "AuditCertificateRevokedEventType", options: RaiseAuditCertificateRevokedEventData): void;
    public raiseEvent(eventType: "AuditCertificateMismatchEventType", options: RaiseAuditCertificateMismatchEventData): void;

    public raiseEvent(eventType: EventTypeLike | UAObjectType, options: RaiseEventData): void {
        /* c8 ignore start */
        if (!this.engine.addressSpace) {
            errorLog("addressSpace missing");
            return;
        }
        /* c8 ignore stop */

        const server = this.engine.addressSpace.findNode("Server") as UAObject;

        /* c8 ignore start */
        if (!server) {
            // xx throw new Error("OPCUAServer#raiseEvent : cannot find Server object");
            return;
        }
        /* c8 ignore stop */

        let eventTypeNode: EventTypeLike | UAObjectType | null = eventType;
        if (typeof eventType === "string") {
            eventTypeNode = this.engine.addressSpace.findEventType(eventType);
            if (eventTypeNode) {
                server.raiseEvent(eventTypeNode, options);
            } else {
                console.warn(" cannot find event type ", eventType);
            }
        } else {
            server.raiseEvent(eventTypeNode, options);
        }
    }

    /**
     * create and register a new session
     * @private
     */
    protected createSession(options: CreateSessionOption): ServerSession {
        /* c8 ignore start */
        if (!this.engine) {
            throw new Error("Internal Error");
        }
        /* c8 ignore stop */
        return this.engine.createSession(options);
    }

    /**
     * retrieve a session by authentication token
     * @private
     */
    public getSession(authenticationToken: NodeId, activeOnly?: boolean): ServerSession | null {
        return this.engine ? this.engine.getSession(authenticationToken, activeOnly) : null;
    }

    /**
     *
     * @param channel
     * @param clientCertificate
     * @param clientNonce
     * @private
     */
    protected computeServerSignature(
        channel: ServerSecureChannelLayer,
        clientCertificate: Certificate,
        clientNonce: Nonce
    ): SignatureData | undefined {
        return computeSignature(clientCertificate, clientNonce, this.getPrivateKey(), channel.securityPolicy);
    }

    /**
     * {@link computeServerSignature} through the opaque key-operations path,
     * so the server's application instance key may be HSM/KMS-held. Default
     * implementation delegates to a subclass's `computeServerSignature`
     * override when one exists (so existing subclasses keep their behavior),
     * and signs through the channel-pinned key operations otherwise.
     * @private
     */
    protected async computeServerSignatureAsync(
        channel: ServerSecureChannelLayer,
        clientCertificate: Certificate,
        clientNonce: Nonce,
        serverNonce?: Nonce
    ): Promise<SignatureData | undefined> {
        const channelBound = this.#channelBoundSignatureContext(channel);
        if (channelBound) {
            // OPC 10000-4, 6.1.8: the signature is bound to the SecureChannel
            const dataToSign = makeServerSignatureData(channelBound.cryptoFactory, {
                ...channelBound,
                clientNonce,
                serverNonce: serverNonce ?? Buffer.alloc(0)
            });
            return await signChannelBoundData(channelBound.cryptoFactory, dataToSign, channel.getIdentityKeyOperations());
        }
        const isOverridden =
            Object.getPrototypeOf(this).computeServerSignature !== OPCUAServerCore.prototype.computeServerSignature;
        if (isOverridden) {
            return this.computeServerSignature(channel, clientCertificate, clientNonce);
        }
        if (channel.securityPolicy === SecurityPolicy.None) {
            // no signature with no security: the key is not asked for. A channel with no security
            // has no key of its own, and the key of its endpoint can be on an elliptic curve.
            return undefined;
        }
        return await computeSignatureAsync(
            clientCertificate,
            clientNonce,
            channel.getIdentityKeyOperations(),
            channel.securityPolicy
        );
    }

    /**
     *
     * @param session
     * @param channel
     * @param clientSignature
     */
    protected verifyClientSignature(
        session: ServerSession,
        channel: ServerSecureChannelLayer,
        clientSignature: SignatureData
    ): boolean {
        const clientCertificate = channel.clientCertificate;
        const securityPolicy = channel.securityPolicy;
        const channelBound = this.#channelBoundSignatureContext(channel);
        if (channelBound) {
            const clientNonce = session.clientNonce;
            if (!clientNonce) {
                return false;
            }
            const dataToVerify = makeClientSignatureData(channelBound.cryptoFactory, {
                ...channelBound,
                serverNonce: session.nonce ?? Buffer.alloc(0),
                clientNonce
            });
            return verifyChannelBoundData(channelBound.cryptoFactory, dataToVerify, clientSignature, clientCertificate);
        }
        const result = verifySignature(
            this.#signedServerCertificate(channel),
            session.nonce,
            clientSignature,
            clientCertificate,
            securityPolicy
        );
        return result;
    }

    /**
     * What the signatures of a session on `channel` need when they are bound to the SecureChannel
     * (OPC 10000-4, 6.1.8), and null when the policy of the channel has the earlier calculation.
     */
    #channelBoundSignatureContext(channel: ServerSecureChannelLayer): {
        cryptoFactory: NonNullable<ReturnType<typeof getCryptoFactory>>;
        channelThumbprint: Buffer;
        serverCertificate: Certificate | undefined;
        serverChannelCertificate: Certificate | null;
        clientChannelCertificate: Certificate | null;
    } | null {
        if (channel.securityPolicy === SecurityPolicy.None) {
            return null;
        }
        const cryptoFactory = getCryptoFactory(channel.securityPolicy);
        if (!cryptoFactory || !usesChannelBoundSignatures(cryptoFactory)) {
            return null;
        }
        const channelThumbprint = channel.channelThumbprint;
        if (!channelThumbprint) {
            throw new Error(`the channel of the policy ${channel.securityPolicy} has no ChannelThumbprint`);
        }
        return {
            cryptoFactory,
            channelThumbprint,
            serverCertificate: this.#applicationCertificateChain(channel)[0],
            serverChannelCertificate: channel.getCertificate(),
            clientChannelCertificate: channel.clientCertificate
        };
    }

    /**
     * The server certificate a client or user token signs with the server nonce,
     * as the whole chain of the channel: verifySignature() tries the leaf first,
     * then this chain (OPC 10000-4 §6.1.8).
     */
    #signedServerCertificate(channel: ServerSecureChannelLayer): Buffer {
        return combine_der(this.#applicationCertificateChain(channel));
    }

    /**
     * The certificate chain of this server for a session on `channel`: the chain of the
     * channel, for every security policy. The certificate of a session is the one that the
     * SecureChannel was opened with (OPC 10000-4 §5.7.2), also after the server has installed
     * a new certificate. A channel with the policy None takes the chain of its endpoint at the
     * first use, and keeps it.
     */
    #applicationCertificateChain(channel: ServerSecureChannelLayer): Certificate[] {
        return channel.getCertificateChain();
    }

    protected isValidUserNameIdentityToken(
        channel: ServerSecureChannelLayer,
        _session: ServerSession,
        userTokenPolicy: UserTokenPolicy,
        userIdentityToken: UserNameIdentityToken,
        _userTokenSignature: SignatureData,
        callback: (err: Error | null, statusCode?: StatusCode) => void
    ): void {
        assert(userIdentityToken instanceof UserNameIdentityToken);

        const securityPolicy = adjustSecurityPolicy(channel, userTokenPolicy.securityPolicyUri);
        if (securityPolicy === SecurityPolicy.None) {
            callback(null, StatusCodes.Good);
            return;
        }
        const cryptoFactory = getCryptoFactory(securityPolicy);

        /* c8 ignore start */
        if (!cryptoFactory) {
            callback(null, StatusCodes.BadSecurityPolicyRejected);
            return;
        }
        /* c8 ignore stop */

        // a policy for a key on an elliptic curve has no asymmetric encryption: the password is an
        // EccEncryptedSecret, and the token names no encryption algorithm
        const secretIsFromKeyAgreement = usesEccEncryptedSecret(securityPolicy);
        /* c8 ignore start */
        if (!secretIsFromKeyAgreement && userIdentityToken.encryptionAlgorithm !== cryptoFactory.asymmetricEncryptionAlgorithm) {
            errorLog("invalid encryptionAlgorithm");
            errorLog("userTokenPolicy", userTokenPolicy.toString());
            errorLog("userTokenPolicy", userIdentityToken.toString());
            callback(null, StatusCodes.BadIdentityTokenInvalid);
            return;
        }
        /* c8 ignore stop */
        const userName = userIdentityToken.userName;
        const password = userIdentityToken.password;
        if (!userName || !password) {
            callback(null, StatusCodes.BadIdentityTokenInvalid);
            return;
        }
        callback(null, StatusCodes.Good);
    }

    /**
     * Checks the signature of a user certificate. It is bound to the SecureChannel (OPC 10000-4, 6.1.8)
     * when the channel and the policy of the user token policy both have the SecureChannelEnhancements.
     */
    #verifyUserTokenSignature(
        channel: ServerSecureChannelLayer,
        session: ServerSession,
        tokenCryptoFactory: NonNullable<ReturnType<typeof getCryptoFactory>>,
        tokenSecurityPolicy: SecurityPolicy,
        serverNonce: Nonce,
        userTokenSignature: SignatureData,
        userCertificate: Certificate
    ): boolean {
        const channelBound = this.#channelBoundSignatureContext(channel);
        if (channelBound && usesChannelBoundSignatures(tokenCryptoFactory)) {
            const clientNonce = session.clientNonce;
            if (!clientNonce) {
                return false;
            }
            const dataToVerify = makeUserTokenSignatureData(tokenCryptoFactory, {
                ...channelBound,
                serverNonce,
                // the hash uses the certificate of CreateSession
                clientCertificate: session.createSessionClientCertificate,
                clientNonce
            });
            return verifyChannelBoundData(tokenCryptoFactory, dataToVerify, userTokenSignature, userCertificate);
        }
        return verifySignature(
            this.#signedServerCertificate(channel),
            serverNonce,
            userTokenSignature,
            userCertificate,
            tokenSecurityPolicy
        );
    }

    protected isValidX509IdentityToken(
        channel: ServerSecureChannelLayer,
        session: ServerSession,
        userTokenPolicy: UserTokenPolicy,
        userIdentityToken: X509IdentityToken,
        userTokenSignature: SignatureData,
        callback: (err: Error | null, statusCode?: StatusCode) => void
    ): void {
        assert(userIdentityToken instanceof X509IdentityToken);
        assert(typeof callback === "function");

        const securityPolicy = adjustSecurityPolicy(channel, userTokenPolicy.securityPolicyUri);

        const cryptoFactory = getCryptoFactory(securityPolicy);
        /* c8 ignore start */
        if (!cryptoFactory) {
            callback(null, StatusCodes.BadSecurityPolicyRejected);
            return;
        }
        /* c8 ignore stop */

        // no audit event here: this validates the token of an ActivateSession call, and the caller
        // (_on_ActivateSessionRequest) raises the AuditActivateSessionEventType for any rejection,
        // with the request's AuditEntryId this method has no access to (OPC 10000-4 v1.05.07 §6.5.6).
        if (!userTokenSignature?.signature) {
            callback(null, StatusCodes.BadUserSignatureInvalid);
            return;
        }

        if (userIdentityToken.policyId !== userTokenPolicy.policyId) {
            errorLog("invalid encryptionAlgorithm");
            errorLog("userTokenPolicy", userTokenPolicy.toString());
            errorLog("userTokenPolicy", userIdentityToken.toString());
            callback(null, StatusCodes.BadSecurityPolicyRejected);
            return;
        }
        const certificate = userIdentityToken.certificateData; /* as Certificate*/
        const nonce = session.nonce;
        if (!nonce || nonce.length === 0) {
            callback(null, StatusCodes.BadNonceInvalid);
            return;
        }
        assert(userTokenSignature.signature instanceof Buffer, "expecting userTokenSignature to be a Buffer");

        // verify proof of possession by checking certificate signature & server nonce correctness
        if (
            !this.#verifyUserTokenSignature(channel, session, cryptoFactory, securityPolicy, nonce, userTokenSignature, certificate)
        ) {
            callback(null, StatusCodes.BadUserSignatureInvalid);
            return;
        }

        // verify if certificate is Valid
        this.userCertificateManager.checkCertificate(certificate, (err, certificateStatus) => {
            /* c8 ignore start */
            if (err) {
                return callback(err);
            }
            /* c8 ignore stop */
            if (this.isAuditing) {
                switch (certificateStatus) {
                    case StatusCodes.Good:
                        break;
                    case StatusCodes.BadCertificateUntrusted:
                        this.raiseEvent("AuditCertificateUntrustedEventType", {
                            severity: { dataType: "UInt16", value: AUDIT_SEVERITY_SECURITY_FAILURE },
                            certificate: {
                                dataType: DataType.ByteString,
                                value: certificate
                            },
                            sourceName: {
                                dataType: DataType.String,
                                value: "Security/Certificate"
                            }
                        });
                        break;
                    case StatusCodes.BadCertificateTimeInvalid:
                    case StatusCodes.BadCertificateIssuerTimeInvalid:
                        this.raiseEvent("AuditCertificateExpiredEventType", {
                            severity: { dataType: "UInt16", value: AUDIT_SEVERITY_SECURITY_FAILURE },
                            certificate: {
                                dataType: DataType.ByteString,
                                value: certificate
                            },
                            sourceName: {
                                dataType: DataType.String,
                                value: "Security/Certificate"
                            }
                        });
                        break;
                    case StatusCodes.BadCertificateRevoked:
                    case StatusCodes.BadCertificateRevocationUnknown:
                    case StatusCodes.BadCertificateIssuerRevocationUnknown:
                        this.raiseEvent("AuditCertificateRevokedEventType", {
                            severity: { dataType: "UInt16", value: AUDIT_SEVERITY_SECURITY_FAILURE },
                            certificate: {
                                dataType: DataType.ByteString,
                                value: certificate
                            },
                            sourceName: {
                                dataType: DataType.String,
                                value: "Security/Certificate"
                            }
                        });
                        break;
                    case StatusCodes.BadCertificateIssuerUseNotAllowed:
                    case StatusCodes.BadCertificateUseNotAllowed:
                    case StatusCodes.BadSecurityChecksFailed:
                        this.raiseEvent("AuditCertificateMismatchEventType", {
                            severity: { dataType: "UInt16", value: AUDIT_SEVERITY_SECURITY_FAILURE },
                            certificate: {
                                dataType: DataType.ByteString,
                                value: certificate
                            },
                            sourceName: {
                                dataType: DataType.String,
                                value: "Security/Certificate"
                            }
                        });
                        break;
                }
            }
            if (
                certificateStatus &&
                (StatusCodes.BadCertificateUntrusted.equals(certificateStatus) ||
                    StatusCodes.BadCertificateTimeInvalid.equals(certificateStatus) ||
                    StatusCodes.BadCertificateIssuerTimeInvalid.equals(certificateStatus) ||
                    StatusCodes.BadCertificateIssuerUseNotAllowed.equals(certificateStatus) ||
                    StatusCodes.BadCertificateIssuerRevocationUnknown.equals(certificateStatus) ||
                    StatusCodes.BadCertificateRevocationUnknown.equals(certificateStatus) ||
                    StatusCodes.BadCertificateRevoked.equals(certificateStatus) ||
                    StatusCodes.BadCertificateUseNotAllowed.equals(certificateStatus) ||
                    StatusCodes.BadSecurityChecksFailed.equals(certificateStatus) ||
                    !StatusCodes.Good.equals(certificateStatus))
            ) {
                /* c8 ignore next */
                doDebug && debugLog("isValidX509IdentityToken => certificateStatus = ", certificateStatus?.toString());

                return callback(null, StatusCodes.BadIdentityTokenRejected);
            }
            if (StatusCodes.Good !== certificateStatus) {
                assert(certificateStatus instanceof StatusCode);
                return callback(null, certificateStatus);
                // return callback(null, StatusCodes.BadIdentityTokenInvalid);
            }

            // verify if certificate is truster or rejected
            // todo: StatusCodes.BadCertificateUntrusted

            // store untrusted certificate to rejected folder
            // todo:
            return callback(null, StatusCodes.Good);
        });
    }

    /**
     * @internal
     */
    protected userNameIdentityTokenAuthenticateUser(
        channel: ServerSecureChannelLayer,
        session: ServerSession,
        userTokenPolicy: UserTokenPolicy,
        userIdentityToken: UserNameIdentityToken,
        callback: (err: Error | null, isAuthorized?: boolean, statusCode?: StatusCode) => void
    ): void {
        assert(userIdentityToken instanceof UserNameIdentityToken);
        // assert(this.isValidUserNameIdentityToken(channel, session, userTokenPolicy, userIdentityToken));

        const securityPolicy = adjustSecurityPolicy(channel, userTokenPolicy.securityPolicyUri);

        const userName = userIdentityToken.userName;
        if (!userName) {
            callback(new Error(" expecting a no null username"));
            return;
        }
        const initialPassword: ByteString = userIdentityToken.password;

        const validateUser = (password: string) => {
            this.userManager
                .isValidUser(session, userName, password)
                .then((isValid) => callback(null, isValid))
                .catch((err) => callback(err));
        };

        // decrypt password if necessary
        if (securityPolicy === SecurityPolicy.None) {
            // not good, password was sent in clear text ...
            validateUser(initialPassword.toString());
            return;
        }

        const serverNonce = session.nonce;
        if (!serverNonce) {
            callback(new Error(" expecting a no null nonce"));
            return;
        }

        const cryptoFactory = getCryptoFactory(securityPolicy);
        /* c8 ignore start */
        if (!cryptoFactory) {
            callback(new Error(" Unsupported security Policy"));
            return;
        }
        /* c8 ignore stop */

        if (usesEccEncryptedSecret(securityPolicy)) {
            // the password is an EccEncryptedSecret for the ephemeral key that this server gave
            const key = session.userTokenEphemeralKey;
            const clientCertificate = channel.clientCertificate;
            if (!key || key.securityPolicy !== securityPolicy || !clientCertificate) {
                callback(null, false, StatusCodes.BadIdentityTokenInvalid);
                return;
            }
            let result: ReturnType<typeof readEccEncryptedSecret>;
            try {
                result = readEccEncryptedSecret(initialPassword, {
                    securityPolicy,
                    receiverPublicKey: key.publicKey,
                    finish: key.finish,
                    senderCertificate: clientCertificate,
                    expectedNonce: serverNonce
                });
            } catch (_err) {
                result = { statusCode: StatusCodes.BadIdentityTokenInvalid };
            }
            if (!result.secret) {
                /* c8 ignore next */
                doDebug && debugLog("the secret of the user name token is refused:", result.reason);
                callback(null, false, result.statusCode);
                return;
            }
            key.used = true;
            validateUser(result.secret.toString("utf-8"));
            return;
        }

        // decrypt through the CHANNEL-PINNED key operations: the password was
        // encrypted against the certificate this session's channel presented,
        // so a server-level key rotation must not change the key used here —
        // and the key itself may be HSM/KMS-held.
        asymmetricDecryptWithKeyOps(cryptoFactory, initialPassword, channel.getKeyOperations()).then(
            (buff) => {
                const result = extractPasswordFromDecryptedBlob(buff, serverNonce);
                if (!result.valid) {
                    // OPC UA Part 4 - Token Encryption and Proof of Possession:
                    // the serverNonce must be appended to the password before
                    // encryption. A blob that does not carry it is a malformed
                    // token, not a wrong credential.
                    return callback(null, false, StatusCodes.BadIdentityTokenInvalid);
                }
                validateUser(result.password);
            },
            () => {
                // an undecryptable password blob is a malformed identity token,
                // not a server error
                callback(null, false, StatusCodes.BadIdentityTokenInvalid);
            }
        );
    }

    /**
     * @internal
     */
    protected isValidUserIdentityToken(
        channel: ServerSecureChannelLayer,
        session: ServerSession,
        userIdentityToken: UserIdentityToken,
        userTokenSignature: SignatureData,
        endpointDescription: EndpointDescription,
        callback: (err: Error | null, statusCode?: StatusCode) => void
    ): void {
        assert(typeof callback === "function");
        /* c8 ignore start */
        if (!userIdentityToken) {
            throw new Error("Invalid token");
        }
        /* c8 ignore stop */

        const userTokenType = getTokenType(userIdentityToken);

        const userTokenPolicy = findUserTokenByPolicy(endpointDescription, userTokenType, userIdentityToken.policyId);
        if (!userTokenPolicy) {
            // cannot find token with this policyId
            callback(null, StatusCodes.BadIdentityTokenInvalid);
            return;
        }
        //
        if (userIdentityToken instanceof UserNameIdentityToken) {
            this.isValidUserNameIdentityToken(channel, session, userTokenPolicy, userIdentityToken, userTokenSignature, callback);
            return;
        }
        if (userIdentityToken instanceof X509IdentityToken) {
            this.isValidX509IdentityToken(channel, session, userTokenPolicy, userIdentityToken, userTokenSignature, callback);
            return;
        }

        callback(null, StatusCodes.Good);
    }

    /**
     *
     * @internal
     * @param channel
     * @param session
     * @param userIdentityToken
     * @param callback
     * @returns {*}
     */
    protected isUserAuthorized(
        channel: ServerSecureChannelLayer,
        session: ServerSession,
        userIdentityToken: UserIdentityToken,
        callback: (err: Error | null, isAuthorized?: boolean, statusCode?: StatusCode) => void
    ): void {
        assert(userIdentityToken);
        assert(typeof callback === "function");

        const userTokenType = getTokenType(userIdentityToken);
        const userTokenPolicy = findUserTokenByPolicy(session.getEndpointDescription(), userTokenType, userIdentityToken.policyId);
        /* c8 ignore start */
        if (!userTokenPolicy) {
            callback(null, false);
            return;
        }
        /* c8 ignore stop */
        // find if a userToken exists
        if (userIdentityToken instanceof UserNameIdentityToken) {
            this.userNameIdentityTokenAuthenticateUser(channel, session, userTokenPolicy, userIdentityToken, callback);
            return;
        }
        setImmediate(callback.bind(null, null, true));
    }

    protected makeServerNonce(): Nonce {
        return randomBytes(32);
    }

    // session services
    protected async _on_CreateSessionRequest(message: Message, channel: ServerSecureChannelLayer): Promise<void> {
        const request = message.request as CreateSessionRequest;
        assert(request instanceof CreateSessionRequest);

        // OPC 10000-4 v1.05.07 §6.5.6: the Session Service Set "shall generate audit Events for both successful
        // and failed Service invocations [...] The CreateSession service shall generate
        // AuditCreateSessionEventType events". Every refusal below goes through here, so each failed
        // request raises exactly one, with Status false.
        function rejectConnection(server: OPCUAServerCore, statusCode: StatusCode): void {
            raiseAuditCreateSessionFailure(server, request, channel, statusCode);
            server.engine.incrementSecurityRejectedSessionCount();

            const response1 = new ServiceFault({
                responseHeader: { serviceResult: statusCode }
            });
            channel.send_response("MSG", response1, message);
            // and close !
        }

        // Release 1.03 OPC Unified Architecture, Part 4 page 24 - CreateSession Parameters
        // client should prove a sessionName
        // Session name is a Human readable string that identifies the Session. The Server makes this name and the
        // sessionId visible in its AddressSpace for diagnostic purposes. The Client should provide a name that is
        // unique for the instance of the Client.
        // If this parameter is not specified the Server shall assign a value.

        if (isNullOrUndefined(request.sessionName)) {
            // see also #198
            // let's the server assign a sessionName for this lazy client.

            /* c8 ignore start */
            doDebug &&
                debugLog(
                    "assigning OPCUAServer.fallbackSessionName because client's sessionName is null ",
                    OPCUAServer.fallbackSessionName
                );
            /* c8 ignore stop */

            request.sessionName = OPCUAServer.fallbackSessionName;
        }

        // Duration Requested maximum number of milliseconds that a Session should remain open without activity.
        // If the Client fails to issue a Service request within this interval, then the Server shall automatically
        // terminate the Client Session.
        const revisedSessionTimeout = _adjust_session_timeout(request.requestedSessionTimeout);

        // Release 1.02 page 27 OPC Unified Architecture, Part 4: CreateSession.clientNonce
        // A random number that should never be used in any other request. This number shall have a minimum length of 32
        // bytes. Profiles may increase the required length. The Server shall use this value to prove possession of
        // its application instance Certificate in the response.
        if (!request.clientNonce || request.clientNonce.length < 32) {
            if (channel.securityMode !== MessageSecurityMode.None) {
                errorLog(
                    chalk.red("SERVER with secure connection: Missing or invalid client Nonce "),
                    request.clientNonce?.toString("hex")
                );

                return rejectConnection(this, StatusCodes.BadNonceInvalid);
            }
        }
        // Reject an over-long client nonce before it reaches the replay cache. This applies in
        // every security mode, including None: a nonce is only key material, so a legitimate value
        // never exceeds MAX_NONCE_LENGTH, and the check keeps the CreateSession path from retaining
        // an arbitrarily large value.
        if (request.clientNonce && request.clientNonce.length > MAX_NONCE_LENGTH) {
            errorLog(chalk.red("SERVER: client Nonce is too large "), request.clientNonce.length, " > ", MAX_NONCE_LENGTH);
            return rejectConnection(this, StatusCodes.BadNonceInvalid);
        }
        if (nonceAlreadyBeenUsed(request.clientNonce)) {
            errorLog(chalk.red("SERVER with secure connection: Nonce has already been used"), request.clientNonce?.toString("hex"));

            return rejectConnection(this, StatusCodes.BadNonceInvalid);
        }
        // OPC 10000-4: on a secured channel the request shall carry the certificate of the
        // SecureChannel; an empty certificate carries no identity and is refused
        if (
            channel.securityMode !== MessageSecurityMode.None &&
            (!request.clientCertificate || request.clientCertificate.length === 0)
        ) {
            return rejectConnection(this, StatusCodes.BadCertificateInvalid);
        }
        // check application spoofing
        // check if applicationUri in createSessionRequest matches applicationUri in client Certificate
        if (!validate_applicationUri(channel, request)) {
            return rejectConnection(this, StatusCodes.BadCertificateUriInvalid);
        }

        // the certificate of the request shall be the one of the SecureChannel
        if (!validate_clientCertificate_is_the_one_of_the_channel(channel, request)) {
            return rejectConnection(this, StatusCodes.BadSecurityChecksFailed);
        }

        this._warnIfEndpointHostNotInCertificate(request.endpointUrl);

        const { errCode, endpoint } = validate_security_endpoint(this, request, channel);
        if (errCode !== StatusCodes.Good) {
            return rejectConnection(this, errCode);
        }

        // From OPCUA V1.03 Part 4 5.6.2 CreateSession
        // A Server application should limit the number of Sessions. To protect against misbehaving Clients and denial
        // of service attacks, the Server shall close the oldest Session that is not activated before reaching the
        // maximum number of supported Sessions. Asked once the request is valid: a refused request takes no
        // room, and closes no other Session to make some.
        if (!(await this.engine.admitSession())) {
            return rejectConnection(this, StatusCodes.BadTooManySessions);
        }

        // A CreateSession can still arrive after shutdown() has begun disposing the
        // engine. Refuse it here, through the same path as every other refusal, so the
        // client gets a ServiceFault: throwing from the engine instead unwinds into a
        // promise nobody awaits, and an unhandled rejection takes the process down
        // rather than failing one request.
        if (this.engine._internalState === "shutdown" || this.engine._internalState === "disposed") {
            return rejectConnection(this, StatusCodes.BadServerHalted);
        }

        // see Release 1.02  27  OPC Unified Architecture, Part 4
        const session = this.createSession({
            clientDescription: request.clientDescription,
            sessionTimeout: revisedSessionTimeout,
            server: this
        });
        session.endpoint = endpoint;

        assert(session);
        assert(session.sessionTimeout === revisedSessionTimeout);

        session.clientDescription = request.clientDescription;
        session.sessionName = request.sessionName || `<unknown session name ${unnamed_session_count++}>`;

        // Depending upon on the  SecurityPolicy  and the  SecurityMode  of the  SecureChannel,  the exchange of
        // ApplicationInstanceCertificates   and  Nonces  may be optional and the signatures may be empty. See
        // Part  7  for the definition of  SecurityPolicies  and the handling of these parameters

        // serverNonce:
        // A random number that should never be used in any other request.
        // This number shall have a minimum length of 32 bytes.
        // The Client shall use this value to prove possession of its application instance
        // Certificate in the ActivateSession request.
        // This value may also be used to prove possession of the userIdentityToken it
        // specified in the ActivateSession request.
        //
        // ( this serverNonce will only be used up to the _on_ActivateSessionRequest
        //   where a new nonce will be created)
        session.nonce = this.makeServerNonce();
        session.channelId = channel.channelId;

        session._attach_channel(channel);

        const certificateChain = this.#applicationCertificateChain(channel);
        const serverCertificateChain = this.sendCertificateChainInCreateSession ? certificateChain : certificateChain.slice(0, 1);

        const hasEncryption = true;
        // If the securityPolicyUri is None and none of the UserTokenPolicies requires encryption
        if (session.channel?.securityMode === MessageSecurityMode.None) {
            // ToDo: Check that none of our insecure endpoint has a a UserTokenPolicy that require encryption
            // and set hasEncryption = false under this condition
        }

        // asynchronous (the server's key may be HSM/KMS-held), so it is
        // computed before the response object is assembled
        session.clientNonce = request.clientNonce;
        session.createSessionClientCertificate = request.clientCertificate;
        const serverSignature = await this.computeServerSignatureAsync(
            channel,
            request.clientCertificate,
            request.clientNonce,
            session.nonce
        );
        const userTokenKeyHeader = await this.#userTokenKeyOfCreateSession(channel, session, request);

        const response = new CreateSessionResponse({
            // A identifier which uniquely identifies the session.
            sessionId: session.nodeId,

            // A unique identifier assigned by the Server to the Session.
            // The token used to authenticate the client in subsequent requests.
            authenticationToken: session.authenticationToken,

            revisedSessionTimeout,

            serverNonce: session.nonce,

            // serverCertificate: type ApplicationServerCertificate
            // The application instance Certificate issued to the Server.
            // A Server shall prove possession by using the private key to sign the Nonce provided
            // by the Client in the request. The Client shall verify that this Certificate is the same as
            // the one it used to create the SecureChannel.
            // The ApplicationInstanceCertificate type is defined in OpCUA 1.03 part 4 - $7.2 page 108
            // If the securityPolicyUri is None and none of the UserTokenPolicies requires
            // encryption, the Server shall not send an ApplicationInstanceCertificate and the Client
            // shall ignore the ApplicationInstanceCertificate.
            serverCertificate: hasEncryption && serverCertificateChain.length > 0 ? combine_der(serverCertificateChain) : undefined,

            // The endpoints provided by the server.
            // The Server shall return a set of EndpointDescriptions available for the serverUri
            // specified in the request.[...]
            // The Client shall verify this list with the list from a Discovery Endpoint if it used a Discovery
            // Endpoint to fetch the EndpointDescriptions.
            // It is recommended that Servers only include the endpointUrl, securityMode,
            // securityPolicyUri, userIdentityTokens, transportProfileUri and securityLevel with all
            // other parameters set to null. Only the recommended parameters shall be verified by
            // the client.
            serverEndpoints: _serverEndpointsForCreateSessionResponse(this, session.endpoint?.endpointUrl || "", request.serverUri),

            // This parameter is deprecated and the array shall be empty.
            serverSoftwareCertificates: null,

            // This is a signature generated with the private key associated with the
            // serverCertificate. This parameter is calculated by appending the clientNonce to the
            // clientCertificate and signing the resulting sequence of bytes.
            // The SignatureAlgorithm shall be the AsymmetricSignatureAlgorithm specified in the
            // SecurityPolicy for the Endpoint.
            // The SignatureData type is defined in 7.30.
            serverSignature,

            // The maximum message size accepted by the server
            // The Client Communication Stack should return a Bad_RequestTooLarge error to the
            // application if a request message exceeds this limit.
            // The value zero indicates that this parameter is not used.
            maxRequestMessageSize: 0x4000000
        });
        if (userTokenKeyHeader) {
            response.responseHeader.additionalHeader = userTokenKeyHeader;
        }

        this.emit("create_session", session);

        session.on(
            "session_closed",
            (session1: ServerSession, deleteSubscriptions: boolean, reason: string, auditEntryId?: string) => {
                assert(typeof reason === "string");
                if (this.isAuditing) {
                    assert(reason === "Timeout" || reason === "Terminated" || reason === "CloseSession" || reason === "Forcing");
                    // OPC 10000-4 v1.05.07 §6.5.6: "The SourceName for Events of this type shall be
                    // 'Session/Timeout' for a Session timeout, 'Session/CloseSession' for a CloseSession
                    // Service call and 'Session/Terminated' for all other cases." "Forcing" (the oldest
                    // unactivated Session closed to make room) is one of the other cases.
                    const sourceName =
                        reason === "Timeout" || reason === "CloseSession" ? `Session/${reason}` : "Session/Terminated";

                    this.raiseEvent("AuditSessionEventType", {
                        /* part 5 -  6.4.3 AuditEventType */
                        actionTimeStamp: { dataType: "DateTime", value: new Date() },
                        status: { dataType: "Boolean", value: true },
                        severity: { dataType: "UInt16", value: AUDIT_SEVERITY_INFO },

                        serverId: { dataType: "String", value: this.serverInfo.applicationUri || "" },

                        // ClientAuditEntryId contains the human-readable AuditEntryId defined in Part 3.
                        // Only present when this close was caused by a client CloseSession request
                        // (reason === "CloseSession"); Timeout/Terminated/Forcing have no request to take it from.
                        clientAuditEntryId: { dataType: "String", value: auditEntryId ?? "" },

                        // The ClientUserId identifies the user of the client requesting an action. The ClientUserId can be
                        // obtained from the UserIdentityToken passed in the ActivateSession call (OPC 10000-5 v1.05.06 §6.4.3).
                        clientUserId: { dataType: "String", value: getClientUserIdForAudit(session1.userIdentityToken) },

                        sourceName: { dataType: "String", value: sourceName },

                        /* part 5 - 6.4.7 AuditSessionEventType */
                        sessionId: { dataType: "NodeId", value: session1.nodeId }
                    });
                }

                this.emit("session_closed", session1, deleteSubscriptions);
            }
        );

        if (this.isAuditing) {
            // ------------------------------------------------------------------------------------------------------
            this.raiseEvent("AuditCreateSessionEventType", {
                /* part 5 -  6.4.3 AuditEventType */
                actionTimeStamp: { dataType: "DateTime", value: new Date() },
                status: { dataType: "Boolean", value: true },
                severity: { dataType: "UInt16", value: AUDIT_SEVERITY_INFO },

                serverId: { dataType: "String", value: this.serverInfo.applicationUri || "" },

                // ClientAuditEntryId contains the human-readable AuditEntryId defined in Part 3.
                clientAuditEntryId: { dataType: "String", value: request.requestHeader.auditEntryId ?? "" },

                // The ClientUserId identifies the user of the client requesting an action. No UserIdentityToken
                // has been supplied yet at CreateSession time, and OPC 10000-5 v1.05.06 §6.4.8 says this parameter "shall be
                // set to the 'System/CreateSession'" for that reason (see CLIENT_USER_ID_CREATE_SESSION).
                clientUserId: { dataType: "String", value: CLIENT_USER_ID_CREATE_SESSION },

                sourceName: { dataType: "String", value: "Session/CreateSession" },

                /* part 5 - 6.4.7 AuditSessionEventType */
                sessionId: { dataType: "NodeId", value: session.nodeId },

                /* part 5 - 6.4.8 AuditCreateSessionEventType */
                // SecureChannelId shall uniquely identify the SecureChannel. The application shall use the same
                // identifier in all AuditEvents related to the Session Service Set (AuditCreateSessionEventType,
                // AuditActivateSessionEventType and their subtypes) and the SecureChannel Service Set
                // (AuditChannelEventType and its subtypes
                secureChannelId: {
                    dataType: "String",
                    value: session.channel?.channelId?.toString() ?? ""
                },

                // Duration
                revisedSessionTimeout: {
                    dataType: "Duration",
                    value: session.sessionTimeout
                },

                // clientCertificate: OPC 10000-5 v1.05.06 §6.4.8 "is the clientCertificate parameter of the
                // CreateSession Service call" - the request's own parameter, the same source the
                // refused-CreateSession path (raiseAuditCreateSessionFailure) already uses, not
                // session.channel.clientCertificate (the certificate that secures the channel
                // itself: a related but distinct value, populated asynchronously and only for a
                // channel whose message security mode is not None).
                clientCertificate: {
                    dataType: "ByteString",
                    value: getRequestClientCertificate(request)
                },

                // clientCertificateThumbprint
                clientCertificateThumbprint: {
                    dataType: "String",
                    value: thumbprint(getRequestClientCertificate(request))
                }
            });
        }
        // -----------------------------------------------------------------------------------------------------------

        assert(response.authenticationToken);
        channel.send_response("MSG", response, message);
    }

    // TODO : implement this:
    //
    // When the ActivateSession Service is called for the first time then the Server shall reject the request
    // if the SecureChannel is not same as the one associated with the CreateSession request.
    // Subsequent calls to ActivateSession may be associated with different SecureChannels. If this is the
    // case then the Server shall verify that the Certificate the Client used to create the new
    // SecureChannel is the same as the Certificate used to create the original SecureChannel. In addition,
    // the Server shall verify that the Client supplied a UserIdentityToken that is identical to the token
    // currently associated with the Session. Once the Server accepts the new SecureChannel it shall
    // reject requests sent via the old SecureChannel.
    /**
     *
     * @private
     *
     *
     */
    protected _on_ActivateSessionRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as ActivateSessionRequest;
        assert(request instanceof ActivateSessionRequest);

        // get session from authenticationToken
        const authenticationToken = request.requestHeader.authenticationToken;

        const session = this.getSession(authenticationToken);

        // OPC 10000-4 v1.05.07 §6.5.6: the Session Service Set "shall generate audit Events for both successful
        // and failed Service invocations"; OPC 10000-5 v1.05.06 §6.4.10: ActivateSession raises an
        // AuditActivateSessionEventType. Every refusal below goes through here, so each failed
        // request raises exactly one, with Status false.
        function rejectConnection(server: OPCUAServerCore, statusCode: StatusCode): void {
            const given = session ? server.activationRefused(session) : undefined;
            raiseAuditActivateSessionEventType.call(server, session, request.requestHeader.auditEntryId ?? "", {
                statusCode,
                userIdentityToken: request.userIdentityToken as UserIdentityToken | null,
                channel
            });
            if (statusCode.equals(StatusCodes.BadSessionIdInvalid)) {
                server.engine.incrementRejectedSessionCount();
            } else {
                server.engine.incrementRejectedSessionCount();
                server.engine.incrementSecurityRejectedSessionCount();
            }

            const response1 = new ActivateSessionResponse({
                responseHeader: { serviceResult: statusCode }
            });

            // the refusal is heard once a session taken from another front is back there
            if (given) given.then(send, send);
            else send();

            function send(): void {
                channel.send_response("MSG", response1, message);
            }
        }

        /* c8 ignore start */
        if (!session) {
            // this may happen when the server has been restarted and a client tries to reconnect, thinking
            // that the previous session may still be active
            /* c8 ignore next */
            doDebug && debugLog(chalk.yellow.bold(" Bad Session in  _on_ActivateSessionRequest"), authenticationToken.toString());

            rejectConnection(this, StatusCodes.BadSessionIdInvalid);
            return;
        }
        /* c8 ignore stop */

        session.keepAlive ? session.keepAlive() : void 0;

        // OpcUA 1.02 part 3 $5.6.3.1 ActiveSession Set page 29
        // When the ActivateSession  Service  is called f or the first time then the Server shall reject the request
        // if the  SecureChannel  is not same as the one associated with the  CreateSession  request.
        if (session.status === "new") {
            // xx if (channel.session_nonce !== session.nonce) {
            if (!channel_has_session(channel, session)) {
                // it looks like session activation is being using a channel that is not the
                // one that have been used to create the session
                errorLog(` channel.sessionTokens === ${Object.keys(channel.sessionTokens).join(" ")}`);
                rejectConnection(this, StatusCodes.BadSessionNotActivated);
                return;
            }
        }

        // OpcUA 1.02 part 3 $5.6.3.1 ActiveSession Set page 29
        // ... Subsequent calls to  ActivateSession  may be associated with different  SecureChannels.  If this is the
        // case then  the  Server  shall verify that the  Certificate  the  Client  used to create the new
        // SecureChannel  is the same as the  Certificate  used to create the original  SecureChannel.
        // OPC 10000-4 v1.05.07: "Lastly, the Server shall verify that the SecurityPolicy and SecurityMode
        // are the same as the original SecureChannel."

        if (session.status === "active") {
            if (session.channel?.channelId !== channel.channelId) {
                warningLog(
                    " Session ",
                    session.sessionName,
                    " is being transferred from channel",
                    chalk.cyan(session.channel?.channelId?.toString()),
                    " to channel ",
                    chalk.cyan(channel.channelId?.toString())
                );

                // session is being reassigned to a new Channel,
                // we shall verify that the certificate used to create the Session is the same as the current
                // channel certificate.
                // the channel's own, or the one it had in the front thread it comes from
                const old_channel_cert_thumbprint = thumbprint(session.channelSecurity?.clientCertificate);
                const new_channel_cert_thumbprint = thumbprint(channel.clientCertificate);

                if (old_channel_cert_thumbprint !== new_channel_cert_thumbprint) {
                    rejectConnection(this, StatusCodes.BadNoValidCertificates); // not sure about this code !
                    return;
                }

                // the security policy and the security mode shall be the same as the original channel
                const originalSecurity = session.channelSecurity;
                if (
                    originalSecurity &&
                    (originalSecurity.securityPolicy !== channel.securityPolicy ||
                        originalSecurity.securityMode !== channel.securityMode)
                ) {
                    rejectConnection(this, StatusCodes.BadSecurityChecksFailed);
                    return;
                }

                // ... In addition the Server shall verify that the  Client  supplied a  UserIdentityToken  that is
                // identical to the token currently associated with the  Session reassign session to new channel.
                if (!sameIdentityToken(session.userIdentityToken, request.userIdentityToken as UserIdentityToken)) {
                    rejectConnection(this, StatusCodes.BadIdentityChangeNotSupported); // not sure about this code !
                    return;
                }
            }
        } else if (session.status === "screwed") {
            // session has been used before being activated => this should be detected and session should be dismissed.
            rejectConnection(this, StatusCodes.BadSessionClosed);
            return;
        } else if (session.status === "closed") {
            warningLog(chalk.yellow.bold(" Bad Session Closed in  _on_ActivateSessionRequest"), authenticationToken.toString());
            rejectConnection(this, StatusCodes.BadSessionClosed);
            return;
        }

        // verify clientSignature provided by the client
        if (!this.verifyClientSignature(session, channel, request.clientSignature)) {
            rejectConnection(this, StatusCodes.BadApplicationSignatureInvalid);
            return;
        }

        const endpoint = session.endpoint;
        if (!endpoint) {
            rejectConnection(this, StatusCodes.BadSessionIdInvalid);
            return;
        }

        // userIdentityToken may be missing , assume anonymous access then
        // (OPC 10000-4 5.7.3: a null userIdentityToken is an AnonymousIdentityToken).
        // When the endpoint does not advertise Anonymous, the token is not valid for it:
        // reject the request instead of letting createAnonymousIdentityToken throw
        // (which would end as a ServiceFault BadInternalError with no audit event).
        // OPC 10000-6, 6.8.2: an ECDHPolicyUri that this server cannot give a key for stops the request
        const requestedEcdhPolicy = this.#requestedKeyAgreementPolicy(request.requestHeader.additionalHeader);
        if (requestedEcdhPolicy !== null && !this.#canGiveUserTokenKey(channel, requestedEcdhPolicy)) {
            rejectConnection(this, StatusCodes.BadSecurityPolicyRejected);
            return;
        }

        if (!request.userIdentityToken) {
            if (!findUserTokenPolicy(endpoint, UserTokenType.Anonymous)) {
                rejectConnection(this, StatusCodes.BadIdentityTokenInvalid);
                return;
            }
            request.userIdentityToken = createAnonymousIdentityToken(endpoint);
        }

        // check request.userIdentityToken is correct ( expected type and correctly formed)
        this.isValidUserIdentityToken(
            channel,
            session,
            request.userIdentityToken as UserIdentityToken,
            request.userTokenSignature,
            endpoint,
            (_err: Error | null, statusCode?: StatusCode) => {
                if (!statusCode || statusCode.isNotGood()) {
                    const rejectionStatusCode =
                        statusCode && statusCode instanceof StatusCode ? statusCode : StatusCodes.BadCertificateInvalid;
                    // e.g. an X509 user token whose signature is missing or invalid (Bad_UserSignatureInvalid)
                    return rejectConnection(this, rejectionStatusCode);
                }

                // check if user access is granted
                this.isUserAuthorized(
                    channel,
                    session,
                    request.userIdentityToken as UserIdentityToken,
                    (err1: Error | null, authorized?: boolean, statusCode?: StatusCode) => {
                        /* c8 ignore start */
                        if (err1) {
                            return rejectConnection(this, StatusCodes.BadInternalError);
                        }
                        /* c8 ignore stop */

                        if (!authorized) {
                            return rejectConnection(this, statusCode || StatusCodes.BadUserAccessDenied);
                        } else {
                            if (session.status !== "new" && session.status !== "active") {
                                // closed while its user was being checked: by the CreateSession of
                                // another client, which made room by closing the oldest Session not
                                // activated yet (OPC 10000-4 5.6.2). Activating it now would bring
                                // back a Session the server no longer counts.
                                return rejectConnection(this, StatusCodes.BadSessionClosed);
                            }
                            if (session.status === "active") {
                                moveSessionToChannel(session, channel);
                            }
                            // kept to tell a mere re-activation on another channel (same user) from a
                            // user change below
                            const previousUserIdentityToken = session.userIdentityToken;
                            session.userIdentityToken = request.userIdentityToken as UserIdentityToken;

                            // OPC 10000-4 v1.05.07 §5.7.3 ActivateSession: a null/empty
                            // localeIds keeps the Session's current list, see setLocaleIds.
                            session.setLocaleIds(request.localeIds);

                            // extract : OPC UA part 4 - 5.6.3
                            // Once used, a serverNonce cannot be used again. For that reason, the Server returns a new
                            // serverNonce each time the ActivateSession Service is called.
                            session.nonce = this.makeServerNonce();

                            session.status = "active";

                            // OPC 10000-18 §5.2.8: a userManager may flag that the
                            // user must change the password; surface it to the Client.
                            const activationStatus = session.passwordChangeRequired
                                ? StatusCodes.GoodPasswordChangeRequired
                                : StatusCodes.Good;

                            const response = new ActivateSessionResponse({
                                responseHeader: { serviceResult: activationStatus },
                                serverNonce: session.nonce
                            });
                            const answer = () => {
                                channel.send_response("MSG", response, message);

                                // send OPCUA Event Notification
                                // see part 5 : 6.4.3 AuditEventType
                                //              6.4.7 AuditSessionEventType
                                //              6.4.10 AuditActivateSessionEventType
                                assert(session.nodeId); // sessionId
                                // xx assert(session.channel.clientCertificate instanceof Buffer);
                                assert(session.sessionTimeout > 0);

                                raiseAuditActivateSessionEventType.call(this, session, request.requestHeader.auditEntryId ?? "");

                                this.emit(
                                    "session_activated",
                                    session,
                                    userIdentityTokenPasswordRemoved(session.userIdentityToken)
                                );

                                if (
                                    previousUserIdentityToken &&
                                    !sameIdentityToken(previousUserIdentityToken, session.userIdentityToken)
                                ) {
                                    // the user changed: the values the monitored items hold were read for the
                                    // previous user and must not reach the new one - drop them, then resend
                                    // the current values with the new identity (a restricted node answers
                                    // BadUserAccessDenied at once)
                                    session.invalidateValuesReadForPreviousUser();
                                }
                                session.resendMonitoredItemInitialValues();
                            };
                            const pending = [
                                this.recordActivation(session),
                                this.#renewUserTokenKey(channel, session, requestedEcdhPolicy, response)
                            ].filter((promise): promise is Promise<void> => !!promise);
                            if (pending.length > 0) {
                                Promise.allSettled(pending)
                                    .then(answer)
                                    .catch((err) => {
                                        errorLog("ActivateSession: cannot complete the activation", (err as Error).message);
                                    });
                            } else {
                                answer();
                            }
                        }
                    }
                );
            }
        );
    }

    /**
     * The `ECDHPolicyUri` of the additional header of a request, when it names a policy with a
     * key agreement. null for no value, and for a value that names another policy: the server
     * has no ephemeral key to give for it, and a request with such a value goes on as before.
     */
    #requestedKeyAgreementPolicy(additionalHeader: unknown): string | null {
        const requested = readEcdhPolicyUri(additionalHeader);
        return requested !== null && usesEccEncryptedSecret(requested as SecurityPolicy) ? requested : null;
    }

    /** true when this server gives an ephemeral key for `securityPolicy` on `channel`: the policy of the channel, with a key agreement */
    #canGiveUserTokenKey(channel: ServerSecureChannelLayer, securityPolicy: string): boolean {
        return securityPolicy === channel.securityPolicy && usesEccEncryptedSecret(channel.securityPolicy);
    }

    /**
     * The additional header of a CreateSession response: a new ephemeral key for the secret of
     * the user identity token, signed with the certificate of the channel (OPC 10000-6, 6.8.2).
     * The client asks with `ECDHPolicyUri`. A client that asks nothing gets the key of the
     * policy of its channel when its endpoint has a user name token that needs it. null when
     * there is nothing to give: no key is made, and nothing is signed, for a session that
     * cannot use it.
     */
    async #userTokenKeyOfCreateSession(
        channel: ServerSecureChannelLayer,
        session: ServerSession,
        request: CreateSessionRequest
    ): Promise<ReturnType<typeof makeEcdhKeyHeader> | null> {
        const requested = this.#requestedKeyAgreementPolicy(request.requestHeader.additionalHeader);
        const endpointTakesSecret =
            usesEccEncryptedSecret(channel.securityPolicy) &&
            (session.endpoint?.userIdentityTokens || []).some(
                (token) =>
                    token.tokenType === UserTokenType.UserName &&
                    usesEccEncryptedSecret(adjustSecurityPolicy(channel, token.securityPolicyUri))
            );
        const securityPolicy = requested ?? (endpointTakesSecret ? channel.securityPolicy : null);
        if (securityPolicy === null) {
            return null;
        }
        if (!this.#canGiveUserTokenKey(channel, securityPolicy)) {
            return makeEcdhKeyHeader(StatusCodes.BadSecurityPolicyRejected);
        }
        try {
            const key = await makeSignedEphemeralKey(channel.securityPolicy, channel.getIdentityKeyOperations());
            session.userTokenEphemeralKey = { securityPolicy, publicKey: key.publicKey, finish: key.finish, used: false };
            return makeEcdhKeyHeader(key);
        } catch (err) {
            warningLog("the ephemeral key for the user identity token could not be made:", (err as Error).message);
            return makeEcdhKeyHeader(StatusCodes.BadInternalError);
        }
    }

    /**
     * After a successful ActivateSession: the server gives a new ephemeral key when the client
     * asked for one, or when the earlier key was used in this request. A key that was used is
     * not taken again (OPC 10000-6, 6.8.2). Nothing to do, and nothing to wait for, in the
     * other cases.
     */
    #renewUserTokenKey(
        channel: ServerSecureChannelLayer,
        session: ServerSession,
        requestedPolicy: string | null,
        response: ActivateSessionResponse
    ): Promise<void> | undefined {
        const current = session.userTokenEphemeralKey;
        if (current?.used) {
            session.userTokenEphemeralKey = null;
        }
        const securityPolicy = requestedPolicy ?? (current?.used ? current.securityPolicy : null);
        if (securityPolicy === null || !this.#canGiveUserTokenKey(channel, securityPolicy)) {
            return undefined;
        }
        return makeSignedEphemeralKey(channel.securityPolicy, channel.getIdentityKeyOperations()).then(
            (key) => {
                session.userTokenEphemeralKey = { securityPolicy, publicKey: key.publicKey, finish: key.finish, used: false };
                response.responseHeader.additionalHeader = makeEcdhKeyHeader(key);
            },
            (err: Error) => {
                // the session is active with no key: the client asks for one with its next ActivateSession
                warningLog("the ephemeral key for the user identity token could not be made:", err.message);
            }
        );
    }

    /**
     * an ActivateSession about to be answered: a server that keeps its sessions in another thread
     * (FrontOPCUAServer) records the activation there first, so that once the client has its answer,
     * the session is active wherever the server is read from. Nothing to wait for here.
     */
    protected recordActivation(_session: ServerSession): Promise<void> | undefined {
        return undefined;
    }

    /**
     * @internal the requests this server answers from their bytes (see ServerSecureChannelParent.leanRequestHandler):
     * none here, FrontOPCUAServer answers the Reads it serves in place
     */
    protected leanRequestHandler(): OPCUAServerEndPoint["leanRequestHandler"] {
        const engine = this.engine as unknown as Pick<ServerEngine, "addressSpace" | "serverCapabilities" | "readSync" | "write">;
        const host: LeanReadHost<NodeId> = {
            getSession: (token, activeOnly) => this.getSession(token, activeOnly),
            get maxNodesPerRead() {
                return engine.serverCapabilities.operationLimits.maxNodesPerRead ?? 0;
            },
            // a Variable read at once: not one whose value is refreshed asynchronously first (prepareRead)
            itemOf: (nodeId) => {
                const node = engine.addressSpace?.findNode(nodeId);
                if (!node || node.nodeClass !== NodeClass.Variable) return null;
                const { refreshFunc, _refreshFuncWrapsGetter } = node as unknown as {
                    refreshFunc?: unknown;
                    _refreshFuncWrapsGetter?: boolean;
                };
                return typeof refreshFunc === "function" && !_refreshFuncWrapsGetter ? null : nodeId;
            },
            read: (context, items, maxAge, timestampsToReturn) =>
                engine.readSync(context, {
                    maxAge,
                    timestampsToReturn,
                    nodesToRead: items.map((nodeId) => ({ nodeId, attributeId: AttributeIds.Value }))
                })
        };
        const writeHost: LeanWriteHost = {
            getSession: host.getSession,
            get maxNodesPerWrite() {
                return engine.serverCapabilities.operationLimits.maxNodesPerWrite ?? 0;
            },
            // the WriteValues, decoded as the normal path does, written by the engine as there
            write: (context, nodesToWrite, count) => {
                const stream = new BinaryStream(Buffer.from(nodesToWrite.buffer, nodesToWrite.byteOffset, nodesToWrite.byteLength));
                stream.length = 4;
                const writeValues: WriteValue[] = new Array(count);
                for (let k = 0; k < count; k++) {
                    const writeValue = new WriteValue();
                    writeValue.decode(stream);
                    writeValues[k] = writeValue;
                }
                return engine.write(context, writeValues);
            }
        };
        return (channel, typeId, body, offset, requestId, securityHeader) =>
            // a listener of "request" sees every request: it gets them decoded
            this.listenerCount("request") === 0 &&
            (leanRead(host, channel, typeId, body, offset, requestId, securityHeader) ||
                leanWrite(writeHost, channel, typeId, body, offset, requestId, securityHeader));
    }

    /**
     * an ActivateSession refused: the session stays as it was (FrontOPCUAServer gives back one it took,
     * and the refusal is answered once it is back)
     */
    protected activationRefused(_session: ServerSession): Promise<void> | undefined {
        return undefined;
    }

    protected prepare(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request;

        // --- check that session is correct
        const authenticationToken = request.requestHeader.authenticationToken;
        const session = this.getSession(authenticationToken, /*activeOnly*/ true);
        if (!session) {
            message.session_statusCode = StatusCodes.BadSessionIdInvalid;
            return;
        }
        message.session = session;

        // --- check that provided session matches session attached to channel
        if (channel.channelId !== session.channelId) {
            if (!(request instanceof ActivateSessionRequest)) {
                // Note: PublishRequests arriving on the new channel before
                // ActivateSession completes the session transfer are expected
                // transient occurrences, not errors worth logging.
                if (request.constructor.name !== "PublishRequest") {
                    errorLog(
                        chalk.red.bgWhite(
                            `ERROR: channel.channelId !== session.channelId  on processing request ${request.constructor.name}`
                        ),
                        channel.channelId,
                        session.channelId
                    );
                }
            }
            message.session_statusCode = StatusCodes.BadSecureChannelIdInvalid;
        } else if (channel_has_session(channel, session)) {
            message.session_statusCode = StatusCodes.Good;
        } else {
            // session ma y have been moved to a different channel
            message.session_statusCode = StatusCodes.BadSecureChannelIdInvalid;
        }
    }

    /**
     * ensure that action is performed on a valid session object,
     * @param ResponseClass the constructor of the response Class
     * @param message
     * @param channel
     * @param actionToPerform
     * @param actionToPerform.session {ServerSession}
     * @param actionToPerform.sendResponse
     * @param actionToPerform.sendResponse.response
     * @param actionToPerform.sendError
     * @param actionToPerform.sendError.statusCode
     * @param actionToPerform.sendError.diagnostics
     *
     * @private
     */
    protected _apply_on_SessionObject(
        ResponseClass: ResponseClassType,
        message: Message,
        channel: ServerSecureChannelLayer,
        actionToPerform: (
            session: ServerSession,
            sendResponse: (response: Response) => void,
            sendError: (statusCode: StatusCode) => void
        ) => void | Promise<void>
    ): void {
        this.#apply_on_SessionObjectAsync(ResponseClass, message, channel, actionToPerform).catch((err) => {
            g_answerInternalError(channel, message, ResponseClass, err);
        });
    }

    async #apply_on_SessionObjectAsync(
        ResponseClass: ResponseClassType,
        message: Message,
        channel: ServerSecureChannelLayer,
        actionToPerform: (
            session: ServerSession,
            sendResponse: (response: Response) => void,
            sendError: (statusCode: StatusCode) => void
        ) => void | Promise<void>
    ): Promise<void> {
        let responseSent = false;
        function sendResponse(response1: Response) {
            responseSent = true;
            try {
                if (message.session) {
                    const counterName = ResponseClass.schema.name.replace("Response", "");
                    message.session.incrementRequestTotalCounter(counterName);
                }
                return channel.send_response("MSG", response1, message);
            } catch (err) {
                warningLog(err);
                /* c8 ignore start */
                if (types.isNativeError(err)) {
                    /* c8 ignore next */
                    errorLog(
                        "Internal error in issuing response\nplease contact support@sterfive.com",
                        message.request.toString(),
                        "\n",
                        response1.toString()
                    );
                }
                /* c8 ignore stop */
                /* c8 ignore next */
                throw err;
            }
        }

        function sendError(statusCode: StatusCode) {
            responseSent = true;
            if (message.session) {
                message.session.incrementRequestErrorCounter(ResponseClass.schema.name.replace("Response", ""));
            }
            return g_sendError(channel, message, ResponseClass, statusCode);
        }

        /* c8 ignore start */
        if (!message.session || message.session_statusCode !== StatusCodes.Good) {
            const sessionStatusCode = message.session_statusCode ?? StatusCodes.BadInternalError;
            const errMessage = `=>${sessionStatusCode.toString()}`;
            const response = new ServiceFault({
                responseHeader: { serviceResult: sessionStatusCode }
            });
            /* c8 ignore next */
            doDebug && debugLog(chalk.red.bold(errMessage), chalk.yellow(sessionStatusCode.toString()), response.constructor.name);
            return sendResponse(response);
        }
        /* c8 ignore stop */

        assert(message.session_statusCode.isGood());

        // OPC UA Specification 1.02 part 4 page 26
        // When a  Session  is terminated, all outstanding requests on the  Session  are aborted and
        // Bad_SessionClosed  StatusCodes  are returned to the  Client. In addition,   the  Server  deletes the entry
        // for the  Client  from its  SessionDiagnostics Array  Variable  and notifies any other  Clients  who were
        // subscribed to this entry.
        if (message.session.status === "closed") {
            // note : use StatusCodes.BadSessionClosed , for pending message for this session
            return sendError(StatusCodes.BadSessionIdInvalid);
        }

        if (message.session.status === "new") {
            // mark session as being screwed ! so it cannot be activated anymore
            message.session.status = "screwed";

            return sendError(StatusCodes.BadSessionNotActivated);
        }

        if (message.session.status !== "active") {
            // mark session as being screwed ! so it cannot be activated anymore
            message.session.status = "screwed";

            // note : use StatusCodes.BadSessionClosed , for pending message for this session
            return sendError(StatusCodes.BadSessionIdInvalid);
        }

        // lets also reset the session watchdog so it doesn't
        // (Sessions are terminated by the Server automatically if the Client fails to issue a Service
        // request on the Session within the timeout period negotiated by the Server in the
        // CreateSession Service response. )
        if (message.session.keepAlive) {
            message.session.keepAlive();
        }
        message.session.incrementTotalRequestCount();
        try {
            await actionToPerform(message.session as ServerSession, sendResponse, sendError);
        } catch (err) {
            // Some callers do not await this promise, so an error thrown by a service action
            // would otherwise become a rejected promise that nothing observes. Answer the client
            // with a ServiceFault and keep the server running.
            errorLog("Internal error while performing a session-scoped service", err);
            if (responseSent) {
                // the action already answered (or failed while answering): send nothing more
                return;
            }
            try {
                sendError(StatusCodes.BadInternalError);
            } catch (err2) {
                // the channel cannot take the ServiceFault either (for example it is closed)
                errorLog("Cannot send the ServiceFault for a session-scoped service", err2);
            }
        }
    }

    protected _apply_on_Subscription(
        ResponseClass: ResponseClassType,
        message: Message,
        channel: ServerSecureChannelLayer,
        actionToPerform: (
            session: ServerSession,
            subscription: Subscription,
            sendResponse: (response: Response) => void,
            sendError: (statusCode: StatusCode) => void
        ) => Promise<void>
    ): void {
        this.#apply_on_SubscriptionAsync(ResponseClass, message, channel, actionToPerform).catch((err) => {
            g_answerInternalError(channel, message, ResponseClass, err);
        });
    }

    async #apply_on_SubscriptionAsync(
        ResponseClass: ResponseClassType,
        message: Message,
        channel: ServerSecureChannelLayer,
        actionToPerform: (
            session: ServerSession,
            subscription: Subscription,
            sendResponse: (response: Response) => void,
            sendError: (statusCode: StatusCode) => void
        ) => Promise<void>
    ): Promise<void> {
        assert(typeof actionToPerform === "function");
        const request = message.request as unknown as { subscriptionId: number };
        assert(Object.hasOwn(request, "subscriptionId"));

        this._apply_on_SessionObject(
            ResponseClass,
            message,
            channel,
            async (
                session: ServerSession,
                sendResponse: (response: Response) => void,
                sendError: (statusCode: StatusCode) => void
            ) => {
                const subscription = session.getSubscription(request.subscriptionId);
                if (!subscription) {
                    return sendError(StatusCodes.BadSubscriptionIdInvalid);
                }
                subscription.resetLifeTimeAndKeepAliveCounters();
                await actionToPerform(session, subscription, sendResponse, sendError);
            }
        );
    }

    protected _apply_on_SubscriptionIds<T>(
        ResponseClass: typeof SetPublishingModeResponse | typeof TransferSubscriptionsResponse | typeof DeleteSubscriptionsResponse,
        message: Message,
        channel: ServerSecureChannelLayer,
        actionToPerform: (session: ServerSession, subscriptionId: number) => Promise<T>
    ): void {
        assert(typeof actionToPerform === "function");
        const request = message.request as unknown as { subscriptionIds: number[] };
        assert(Object.hasOwn(request, "subscriptionIds"));

        this._apply_on_SessionObject(
            ResponseClass,
            message,
            channel,
            async (
                session: ServerSession,
                sendResponse: (response: Response) => void,
                sendError: (statusCode: StatusCode) => void
            ) => {
                const subscriptionIds = request.subscriptionIds;

                if (!request.subscriptionIds || request.subscriptionIds.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }

                // check minimal
                if (
                    request.subscriptionIds.length >
                    Math.min(
                        this.engine.serverCapabilities.maxSubscriptionsPerSession,
                        this.engine.serverCapabilities.maxSubscriptions
                    )
                ) {
                    return sendError(StatusCodes.BadTooManyOperations);
                }

                const promises: Promise<T>[] = subscriptionIds.map((subscriptionId: number) =>
                    actionToPerform(session, subscriptionId)
                );
                const results: T[] = await Promise.all(promises);

                const serviceResult: StatusCode = StatusCodes.Good;
                const response = new ResponseClass({
                    responseHeader: {
                        serviceResult
                    },
                    results: results as unknown as StatusCode[]
                });
                sendResponse(response);
            }
        );
    }

    protected _apply_on_Subscriptions(
        ResponseClass: typeof SetPublishingModeResponse | typeof TransferSubscriptionsResponse | typeof DeleteSubscriptionsResponse,
        message: Message,
        channel: ServerSecureChannelLayer,
        actionToPerform: (session: ServerSession, subscription: Subscription) => Promise<StatusCode>
    ): void {
        this._apply_on_SubscriptionIds<StatusCode>(
            ResponseClass,
            message,
            channel,
            async (session: ServerSession, subscriptionId: number) => {
                /* c8 ignore start */
                if (isSubscriptionIdInvalid(subscriptionId)) {
                    return StatusCodes.BadSubscriptionIdInvalid;
                }
                /* c8 ignore stop */
                const subscription = session.getSubscription(subscriptionId);
                if (!subscription) {
                    return StatusCodes.BadSubscriptionIdInvalid;
                }
                return actionToPerform(session, subscription);
            }
        );
    }

    private async _closeSession(
        authenticationToken: NodeId,
        deleteSubscriptions: boolean,
        reason: ClosingReason,
        auditEntryId?: string
    ): Promise<void> {
        if (deleteSubscriptions && this.options.onDeleteMonitoredItem) {
            const session = this.getSession(authenticationToken);
            if (session) {
                const subscriptions = session.publishEngine.subscriptions;
                for (const subscription of subscriptions) {
                    const onDeleteFn = this.options.onDeleteMonitoredItem;
                    await subscription.applyOnMonitoredItem(async (monitoredItem: MonitoredItem) => {
                        await onDeleteFn(subscription, monitoredItem);
                    });
                }
            }
        }
        await this.engine.closeSession(authenticationToken, deleteSubscriptions, reason, auditEntryId);
    }
    /**
     * @param message
     * @param channel
     * @private
     */
    protected _on_CloseSessionRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as CloseSessionRequest;
        assert(request instanceof CloseSessionRequest);

        message.session_statusCode = StatusCodes.Good;

        function sendError(statusCode: StatusCode) {
            return g_sendError(channel, message, CloseSessionResponse, statusCode);
        }

        function sendResponse(response1: CloseSessionResponse) {
            channel.send_response("MSG", response1, message);
        }

        // do not use _apply_on_SessionObject
        // this._apply_on_SessionObject(CloseSessionResponse, message, channel, function (session) {
        // });

        const session = message.session as ServerSession | undefined;
        if (!session) {
            sendError(StatusCodes.BadSessionIdInvalid);
            return;
        }

        // OPC 10000-4 §5.6.4: a Session belongs to the SecureChannel that created it (or
        // that ActivateSession last rebound it to); ActivateSession is the only Service
        // allowed to move it. A CloseSession arriving on any other channel must be
        // rejected with Bad_SessionIdInvalid, otherwise a peer that merely learns another
        // Client's SessionId/AuthenticationToken could terminate that Client's Session
        // from an unrelated channel.
        if (session.channel !== channel) {
            sendError(StatusCodes.BadSessionIdInvalid);
            return;
        }

        // session has been created but not activated !
        const _wasNotActivated = session.status === "new";

        (async () => {
            try {
                await this._closeSession(
                    request.requestHeader.authenticationToken,
                    request.deleteSubscriptions,
                    "CloseSession",
                    request.requestHeader.auditEntryId ?? ""
                );

                // if (false && wasNotActivated) {
                //  return sendError(StatusCodes.BadSessionNotActivated);
                // }

                const response = new CloseSessionResponse({});
                sendResponse(response);
            } catch (_err) {
                sendError(StatusCodes.BadInternalError);
            }
        })();
    }

    // browse services
    /**
     * @param message
     * @param channel
     * @private
     */
    protected _on_BrowseRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as BrowseRequest;
        assert(request instanceof BrowseRequest);
        const diagnostic: Record<string, unknown> = {};

        this._apply_on_SessionObject(
            BrowseResponse,
            message,
            channel,
            (session: ServerSession, sendResponse: (response: Response) => void, sendError: (statusCode: StatusCode) => void) => {
                let response: BrowseResponse;
                // test view
                if (request.view && !request.view.viewId.isEmpty()) {
                    const addressSpace = this.engine.addressSpace;
                    if (!addressSpace) {
                        return sendError(StatusCodes.BadInternalError);
                    }
                    let theView: UAView | null = addressSpace.findNode(request.view.viewId) as UAView;
                    if (theView && theView.nodeClass !== NodeClass.View) {
                        // Error: theView is not a View
                        diagnostic.localizedText = { text: "Expecting a view here" };
                        theView = null;
                    }
                    if (!theView) {
                        return sendError(StatusCodes.BadViewIdUnknown);
                    }
                }

                if (!request.nodesToBrowse || request.nodesToBrowse.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }

                if (this.engine.serverCapabilities.operationLimits.maxNodesPerBrowse > 0) {
                    if (request.nodesToBrowse.length > this.engine.serverCapabilities.operationLimits.maxNodesPerBrowse) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }

                // limit results to requestedMaxReferencesPerNode further so it never exceed a too big number
                const requestedMaxReferencesPerNode = Math.min(9876, request.requestedMaxReferencesPerNode);
                assert(request.nodesToBrowse[0].schema.name === "BrowseDescription");

                const context = session.sessionContext;
                const browseAll = (_nodesToBrowse: BrowseDescriptionOptions[], callack: CallbackT<BrowseResult[]>) => {
                    const f = callbackify(this.engine.browseWithAutomaticExpansion).bind(this.engine);
                    f(request.nodesToBrowse ?? [], context, callack);
                };
                // handle continuation point and requestedMaxReferencesPerNode
                const maxBrowseContinuationPoints = this.engine.serverCapabilities.maxBrowseContinuationPoints;

                innerBrowse(
                    {
                        browseAll,
                        context,
                        continuationPointManager: session.continuationPointManager,
                        requestedMaxReferencesPerNode,
                        maxBrowseContinuationPoints
                    },
                    request.nodesToBrowse,
                    (_err, results) => {
                        if (!results) {
                            return sendError(StatusCodes.BadInternalError);
                        }
                        assert(results[0].schema.name === "BrowseResult");
                        response = new BrowseResponse({
                            diagnosticInfos: undefined,
                            results
                        });
                        sendResponse(response);
                    }
                );
            }
        );
    }

    /**
     */
    protected _on_BrowseNextRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as BrowseNextRequest;
        assert(request instanceof BrowseNextRequest);
        this._apply_on_SessionObject(
            BrowseNextResponse,
            message,
            channel,
            (session: ServerSession, sendResponse: (response: Response) => void, sendError: (statusCode: StatusCode) => void) => {
                if (!request.continuationPoints || request.continuationPoints.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }
                innerBrowseNext(
                    {
                        continuationPointManager: session.continuationPointManager
                    },
                    request.continuationPoints,
                    request.releaseContinuationPoints,
                    (err, results) => {
                        if (err) {
                            return sendError(StatusCodes.BadInternalError);
                        }
                        const response = new BrowseNextResponse({
                            diagnosticInfos: undefined,
                            results
                        });
                        sendResponse(response);
                    }
                );
            }
        );
    }

    // read services
    protected _on_ReadRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as ReadRequest;

        this._apply_on_SessionObject(
            ReadResponse,
            message,
            channel,
            (session: ServerSession, sendResponse: (response: Response) => void, sendError: (statusCode: StatusCode) => void) => {
                const context = session.sessionContext;

                const timestampsToReturn = request.timestampsToReturn;

                if (timestampsToReturn === TimestampsToReturn.Invalid) {
                    return sendError(StatusCodes.BadTimestampsToReturnInvalid);
                }

                if (request.maxAge < 0) {
                    return sendError(StatusCodes.BadMaxAgeInvalid);
                }

                request.nodesToRead = request.nodesToRead || [];

                if (!request.nodesToRead || request.nodesToRead.length <= 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }

                // limit size of nodesToRead array to maxNodesPerRead
                if (this.engine.serverCapabilities.operationLimits.maxNodesPerRead > 0) {
                    if (request.nodesToRead.length > this.engine.serverCapabilities.operationLimits.maxNodesPerRead) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }

                // proceed with registered nodes alias resolution
                for (const nodeToRead of request.nodesToRead) {
                    nodeToRead.nodeId = session.resolveRegisteredNode(nodeToRead.nodeId);
                }

                // ask for a refresh of asynchronous variables, then read: the whole of it runs
                // before this handler returns when no Variable is asynchronous, which is the
                // common case, and the response leaves with the others of the same tick
                this.engine.prepareRead(context, request, (_err?: Error | null) => {
                    let results: DataValue[];
                    try {
                        results = this.engine.readSync(context, request);
                    } catch (err) {
                        errorLog("Read: internal error", (err as Error).message);
                        return sendError(StatusCodes.BadInternalError);
                    }
                    assert(results.length === request.nodesToRead?.length);

                    // null: the response is built with its defaults set directly, rather
                    // than through the schema, field by field, header included
                    const response = new ReadResponse(null);
                    // set it here for performance
                    response.results = results;
                    sendResponse(response);
                });
            }
        );
    }

    // read services
    protected _on_HistoryReadRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as HistoryReadRequest;

        assert(request instanceof HistoryReadRequest);

        this._apply_on_SessionObject(
            HistoryReadResponse,
            message,
            channel,
            (session: ServerSession, sendResponse: (response: Response) => void, sendError: (statsCode: StatusCode) => void) => {
                const timestampsToReturn = request.timestampsToReturn;

                if (timestampsToReturn === TimestampsToReturn.Invalid) {
                    return sendError(StatusCodes.BadTimestampsToReturnInvalid);
                }

                request.nodesToRead = request.nodesToRead || [];

                if (!request.nodesToRead || request.nodesToRead.length <= 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }

                assert(request.nodesToRead[0].schema.name === "HistoryReadValueId");

                // limit size of nodesToRead array to maxNodesPerRead
                if (this.engine.serverCapabilities.operationLimits.maxNodesPerRead > 0) {
                    if (request.nodesToRead.length > this.engine.serverCapabilities.operationLimits.maxNodesPerRead) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }
                // todo : handle
                if (this.engine.serverCapabilities.operationLimits.maxNodesPerHistoryReadData > 0) {
                    if (request.nodesToRead.length > this.engine.serverCapabilities.operationLimits.maxNodesPerHistoryReadData) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }
                if (this.engine.serverCapabilities.operationLimits.maxNodesPerHistoryReadEvents > 0) {
                    if (request.nodesToRead.length > this.engine.serverCapabilities.operationLimits.maxNodesPerHistoryReadEvents) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }

                const context = session.sessionContext;

                // ask for a refresh of asynchronous variables. As for a Read, a refresh that reports an error
                // leaves a Bad value in its Variable: the history is read all the same
                this.engine.refreshValues(
                    request.nodesToRead,
                    0,
                    (_err?: Error | null) => {
                        this.engine
                            .historyRead(context, request)
                            .then((results: HistoryReadResult[]) => {
                                assert(results[0].schema.name === "HistoryReadResult");
                                assert(results.length === request.nodesToRead?.length);

                                const response = new HistoryReadResponse({
                                    diagnosticInfos: undefined,
                                    results
                                });

                                assert(response.diagnosticInfos?.length === 0);
                                sendResponse(response);
                            })
                            .catch((_err) => {
                                return sendError(StatusCodes.BadHistoryOperationInvalid);
                            });
                    },
                    context
                );
            }
        );
    }

    /*
   // write services
   // OPCUA Specification 1.02 Part 3 : 5.10.4 Write
   // This Service is used to write values to one or more Attributes of one or more Nodes. For constructed
   // Attribute values whose elements are indexed, such as an array, this Service allows Clients to write
   // the entire set of indexed values as a composite, to write individual elements or to write ranges of
   // elements of the composite.
   // The values are written to the data source, such as a device, and the Service does not return until it writes
   // the values or determines that the value cannot be written. In certain cases, the Server will successfully
   // to an intermediate system or Server, and will not know if the data source was updated properly. In these cases,
   // the Server should report a success code that indicates that the write was not verified.
   // In the cases where the Server is able to verify that it has successfully written to the data source,
   // it reports an unconditional success.
   */
    protected _on_WriteRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as WriteRequest;
        assert(request instanceof WriteRequest);
        assert(!request.nodesToWrite || Array.isArray(request.nodesToWrite));

        this._apply_on_SessionObject(
            WriteResponse,
            message,
            channel,
            (session: ServerSession, sendResponse: (response: Response) => void, sendError: (statusCode: StatusCode) => void) => {
                if (!request.nodesToWrite || request.nodesToWrite.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }

                if (this.engine.serverCapabilities.operationLimits.maxNodesPerWrite > 0) {
                    if (request.nodesToWrite.length > this.engine.serverCapabilities.operationLimits.maxNodesPerWrite) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }

                // proceed with registered nodes alias resolution
                let aliased = false;
                for (const nodeToWrite of request.nodesToWrite) {
                    const nodeId = session.resolveRegisteredNode(nodeToWrite.nodeId);
                    aliased ||= nodeId !== nodeToWrite.nodeId;
                    nodeToWrite.nodeId = nodeId;
                }
                if (aliased) {
                    // the bytes the WriteValues arrived as name the aliases, not the nodes
                    forgetEncodedNodesToWrite(request.nodesToWrite);
                }

                const context = session.sessionContext;

                assert(request.nodesToWrite[0].schema.name === "WriteValue");

                this.engine
                    .write(context, request.nodesToWrite)
                    .then((results: StatusCode[]) => {
                        assert(results?.length === request.nodesToWrite?.length);
                        const response = new WriteResponse({
                            diagnosticInfos: undefined,
                            results
                        });
                        sendResponse(response);
                    })
                    .catch((err) => {
                        errorLog(err);
                        sendError(StatusCodes.BadInternalError);
                    });
            }
        );
    }

    // subscription services
    protected _on_CreateSubscriptionRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const engine = this.engine;
        if (!this.engineServesSubscriptions()) {
            g_sendError(channel, message, CreateSubscriptionResponse, StatusCodes.BadSessionClosed);
            return;
        }
        const request = message.request as CreateSubscriptionRequest;
        assert(request instanceof CreateSubscriptionRequest);

        this._apply_on_SessionObject(
            CreateSubscriptionResponse,
            message,
            channel,
            (session: ServerSession, sendResponse: (response: Response) => void, sendError: (statusCode: StatusCode) => void) => {
                const context = session.sessionContext;

                if (session.currentSubscriptionCount >= this.engine.serverCapabilities.maxSubscriptionsPerSession) {
                    return sendError(StatusCodes.BadTooManySubscriptions);
                }

                if (this.currentSubscriptionCount >= this.engine.serverCapabilities.maxSubscriptions) {
                    return sendError(StatusCodes.BadTooManySubscriptions);
                }

                const subscription = session.createSubscription(request);

                subscription.on("monitoredItem", (monitoredItem: MonitoredItem) => {
                    prepareMonitoredItem(context, engine.nodeFinder, monitoredItem);
                });

                const response = new CreateSubscriptionResponse({
                    revisedLifetimeCount: subscription.lifeTimeCount,
                    revisedMaxKeepAliveCount: subscription.maxKeepAliveCount,
                    revisedPublishingInterval: subscription.publishingInterval,
                    subscriptionId: subscription.id
                });
                sendResponse(response);
            }
        );
    }

    protected _on_DeleteSubscriptionsRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as DeleteSubscriptionsRequest;
        assert(request instanceof DeleteSubscriptionsRequest);
        this._apply_on_SubscriptionIds(
            DeleteSubscriptionsResponse,
            message,
            channel,
            async (session: ServerSession, subscriptionId: number) => {
                let subscription = this.engine.findOrphanSubscription(subscriptionId);
                /* c8 ignore start */
                if (subscription) {
                    // OPC 10000-4: only the owning user may delete an orphaned subscription, the same
                    // ownership rule TransferSubscriptions enforces. Check before the pre-delete hook
                    // runs or anything is destroyed.
                    if (!this.engine.mayDeleteOrphanSubscription(session, subscription)) {
                        return StatusCodes.BadUserAccessDenied;
                    }
                    warningLog("Deleting an orphan subscription", subscriptionId);

                    await this._beforeDeleteSubscription(subscription);
                    return this.engine.deleteOrphanSubscription(subscription);
                }
                /* c8 ignore stop */

                subscription = session.getSubscription(subscriptionId);
                if (subscription) {
                    await this._beforeDeleteSubscription(subscription);
                }

                return session.deleteSubscription(subscriptionId);
            }
        );
    }

    protected _on_TransferSubscriptionsRequest(message: Message, channel: ServerSecureChannelLayer): void {
        //
        // sendInitialValue Boolean
        //    A Boolean parameter with the following values:
        //    TRUE      the first Publish response(s) after the TransferSubscriptions call shall
        //              contain the current values of all Monitored Items in the Subscription where
        //              the Monitoring Mode is set to Reporting.
        //    FALSE     the first Publish response after the TransferSubscriptions call shall contain only the value
        //              changes since the last Publish response was sent.
        //    This parameter only applies to MonitoredItems used for monitoring Attribute changes.
        //

        const engine = this.engine;

        const request = message.request as TransferSubscriptionsRequest;
        assert(request instanceof TransferSubscriptionsRequest);
        this._apply_on_SubscriptionIds(
            TransferSubscriptionsResponse,
            message,
            channel,
            async (session: ServerSession, subscriptionId: number) =>
                await engine.transferSubscription(session, subscriptionId, request.sendInitialValues)
        );
    }

    protected _on_CreateMonitoredItemsRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const engine = this.engine;
        if (!this.engineServesSubscriptions()) {
            g_sendError(channel, message, CreateMonitoredItemsResponse, StatusCodes.BadSessionClosed);
            return;
        }

        const request = message.request as CreateMonitoredItemsRequest;
        assert(request instanceof CreateMonitoredItemsRequest);

        this._apply_on_Subscription(
            CreateMonitoredItemsResponse,
            message,
            channel,
            async (
                session: ServerSession,
                subscription: Subscription,
                sendResponse: (response: Response) => void,
                sendError: (statusCode: StatusCode) => void
            ): Promise<void> => {
                const timestampsToReturn = request.timestampsToReturn;
                if (timestampsToReturn === TimestampsToReturn.Invalid) {
                    return sendError(StatusCodes.BadTimestampsToReturnInvalid);
                }

                if (!request.itemsToCreate || request.itemsToCreate.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }
                if (this.engine.serverCapabilities.operationLimits.maxMonitoredItemsPerCall > 0) {
                    if (request.itemsToCreate.length > this.engine.serverCapabilities.operationLimits.maxMonitoredItemsPerCall) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }

                // the nodes of a front thread's compact namespaces are described by its engine first
                const preparing = engine.prepareMonitoredItems(session.sessionContext, request.itemsToCreate);
                if (preparing) {
                    await preparing;
                }

                const options = this.options as OPCUAServerOptions;
                let results: MonitoredItemCreateResult[] = [];
                if (options.onCreateMonitoredItem) {
                    const resultsPromise = request.itemsToCreate.map(async (monitoredItemCreateRequest) => {
                        const { monitoredItem, createResult } = subscription.preCreateMonitoredItem(
                            engine.nodeFinder,
                            timestampsToReturn,
                            monitoredItemCreateRequest
                        );
                        if (monitoredItem) {
                            if (options.onCreateMonitoredItem) {
                                await options.onCreateMonitoredItem(subscription, monitoredItem);
                            }
                            subscription.postCreateMonitoredItem(monitoredItem, monitoredItemCreateRequest, createResult);
                        }
                        return createResult;
                    });
                    results = await Promise.all(resultsPromise);
                } else {
                    results = request.itemsToCreate.map((monitoredItemCreateRequest) => {
                        const { monitoredItem, createResult } = subscription.preCreateMonitoredItem(
                            engine.nodeFinder,
                            timestampsToReturn,
                            monitoredItemCreateRequest
                        );
                        if (monitoredItem) {
                            subscription.postCreateMonitoredItem(monitoredItem, monitoredItemCreateRequest, createResult);
                        }
                        return createResult;
                    });
                }
                // a session worker's engine watches the items before the client hears of them
                const ready = engine.monitoredItemsReady();
                if (ready) {
                    await ready;
                }
                const response = new CreateMonitoredItemsResponse({
                    responseHeader: { serviceResult: StatusCodes.Good },
                    results
                    // ,diagnosticInfos: []
                });
                sendResponse(response);
            }
        );
    }

    protected _on_ModifySubscriptionRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as ModifySubscriptionRequest;
        assert(request instanceof ModifySubscriptionRequest);

        this._apply_on_Subscription(
            ModifySubscriptionResponse,
            message,
            channel,
            async (
                _session: ServerSession,
                subscription: Subscription,
                sendResponse: (response: ModifySubscriptionResponse) => void,
                _sendError: (statusCode: StatusCode) => void
            ) => {
                subscription.modify(request);

                const response = new ModifySubscriptionResponse({
                    revisedLifetimeCount: subscription.lifeTimeCount,
                    revisedMaxKeepAliveCount: subscription.maxKeepAliveCount,
                    revisedPublishingInterval: subscription.publishingInterval
                });

                sendResponse(response);
            }
        );
    }

    protected _on_ModifyMonitoredItemsRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as ModifyMonitoredItemsRequest;

        assert(request instanceof ModifyMonitoredItemsRequest);
        this._apply_on_Subscription(
            ModifyMonitoredItemsResponse,
            message,
            channel,
            async (
                _session: ServerSession,
                subscription: Subscription,
                sendResponse: (response: ModifyMonitoredItemsResponse) => void,
                sendError: (statusCode: StatusCode) => void
            ) => {
                const timestampsToReturn = request.timestampsToReturn;
                if (timestampsToReturn === TimestampsToReturn.Invalid) {
                    return sendError(StatusCodes.BadTimestampsToReturnInvalid);
                }

                if (!request.itemsToModify || request.itemsToModify.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }

                /* c8 ignore start */
                if (this.engine.serverCapabilities.operationLimits.maxMonitoredItemsPerCall > 0) {
                    if (request.itemsToModify.length > this.engine.serverCapabilities.operationLimits.maxMonitoredItemsPerCall) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }
                /* c8 ignore stop */

                const itemsToModify = request.itemsToModify; // MonitoredItemModifyRequest

                const preparing = this.engine.prepareItemsToModify(itemsToModify);
                if (preparing) {
                    await preparing;
                }

                function modifyMonitoredItem(item: MonitoredItemModifyRequest) {
                    const monitoredItemId = item.monitoredItemId;
                    const monitoredItem = subscription.getMonitoredItem(monitoredItemId);
                    if (!monitoredItem) {
                        return new MonitoredItemModifyResult({
                            statusCode: StatusCodes.BadMonitoredItemIdInvalid
                        });
                    }

                    // A negative or non-finite samplingInterval asks for the subscription's
                    // publishing interval (OPC 10000-4 5.12.1.2 revises, does not reject). The
                    // test is !(x >= 0) so that NaN is caught too; Create does the same in
                    // Subscription.adjustSamplingInterval.
                    if (!(item.requestedParameters.samplingInterval >= 0)) {
                        item.requestedParameters.samplingInterval = subscription.publishingInterval;
                    }
                    return monitoredItem.modify(timestampsToReturn, item.requestedParameters);
                }

                const results = itemsToModify.map(modifyMonitoredItem);

                const response = new ModifyMonitoredItemsResponse({
                    results
                });
                sendResponse(response);
            }
        );
    }

    protected _on_PublishRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as PublishRequest;
        assert(request instanceof PublishRequest);

        this._apply_on_SessionObject(
            PublishResponse,
            message,
            channel,
            (session: ServerSession, sendResponse: (response: Response) => void, _sendError: (statusCode: StatusCode) => void) => {
                assert(session);
                assert(session.publishEngine); // server.publishEngine doesn't exists, OPCUAServer has probably shut down already
                session.publishEngine._on_PublishRequest(request, (_request1, response) => {
                    sendResponse(response);
                });
            }
        );
    }

    protected _on_SetPublishingModeRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as SetPublishingModeRequest;
        assert(request instanceof SetPublishingModeRequest);
        const publishingEnabled = request.publishingEnabled;
        this._apply_on_Subscriptions(
            SetPublishingModeResponse,
            message,
            channel,
            async (_session: ServerSession, subscription: Subscription) => {
                return subscription.setPublishingMode(publishingEnabled);
            }
        );
    }

    protected _on_DeleteMonitoredItemsRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as DeleteMonitoredItemsRequest;
        assert(request instanceof DeleteMonitoredItemsRequest);

        this._apply_on_Subscription(
            DeleteMonitoredItemsResponse,
            message,
            channel,
            async (
                _session: ServerSession,
                subscription: Subscription,
                sendResponse: (response: Response) => void,
                sendError: (statusCode: StatusCode) => void
            ) => {
                /* c8 ignore start */
                if (!request.monitoredItemIds || request.monitoredItemIds.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }
                /* c8 ignore stop */

                /* c8 ignore start */
                if (this.engine.serverCapabilities.operationLimits.maxMonitoredItemsPerCall > 0) {
                    if (request.monitoredItemIds.length > this.engine.serverCapabilities.operationLimits.maxMonitoredItemsPerCall) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }
                /* c8 ignore stop */

                try {
                    // The onDeleteMonitoredItem hook is per item and may be async, so it
                    // still runs one at a time. The removal itself is done for the whole
                    // batch, in a single pass over the pending notifications instead of
                    // one pass per item.
                    if (this.options.onDeleteMonitoredItem) {
                        for (const monitoredItemId of request.monitoredItemIds) {
                            const monitoredItem = subscription.getMonitoredItem(monitoredItemId);
                            if (monitoredItem) {
                                await this.options.onDeleteMonitoredItem(subscription, monitoredItem);
                            }
                        }
                    }
                    const results = subscription.removeMonitoredItems(request.monitoredItemIds);

                    const response = new DeleteMonitoredItemsResponse({
                        diagnosticInfos: undefined,
                        results
                    });

                    sendResponse(response);
                } catch (err) {
                    warningLog(err);
                    return sendError(StatusCodes.BadInternalError);
                }
            }
        );
    }
    protected _on_SetTriggeringRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as SetTriggeringRequest;
        assert(request instanceof SetTriggeringRequest);

        this._apply_on_Subscription(
            SetTriggeringResponse,
            message,
            channel,
            async (
                _session: ServerSession,
                subscription: Subscription,
                sendResponse: (response: Response) => void,
                sendError: (statusCode: StatusCode) => void
            ) => {
                /* */
                const { triggeringItemId, linksToAdd, linksToRemove } = request;

                /**
                 * The MaxMonitoredItemsPerCall Property indicates
                 * [...]
                 *  • the maximum size of the sum of the linksToAdd and linksToRemove arrays when a
                 *    Client calls the SetTriggering Service.
                 *
                 */
                const maxElements = (linksToAdd ? linksToAdd.length : 0) + (linksToRemove ? linksToRemove.length : 0);
                if (this.engine.serverCapabilities.operationLimits.maxMonitoredItemsPerCall > 0) {
                    if (maxElements > this.engine.serverCapabilities.operationLimits.maxMonitoredItemsPerCall) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }

                const { addResults, removeResults, statusCode } = subscription.setTriggering(
                    triggeringItemId,
                    linksToAdd,
                    linksToRemove
                );
                if (statusCode.isNotGood()) {
                    const response = new ServiceFault({
                        responseHeader: { serviceResult: statusCode }
                    });
                    sendResponse(response);
                } else {
                    const response = new SetTriggeringResponse({
                        responseHeader: { serviceResult: statusCode },

                        addResults,
                        removeResults,
                        addDiagnosticInfos: null,
                        removeDiagnosticInfos: null
                    });
                    sendResponse(response);
                }
            }
        );
    }

    protected async _beforeDeleteSubscription(subscription: Subscription): Promise<void> {
        if (!this.options.onDeleteMonitoredItem) {
            return;
        }
        const t = this.options.onDeleteMonitoredItem.bind(null, subscription);
        const functor = async (monitoredItem: MonitoredItem) => {
            await t(monitoredItem);
        };
        await subscription.applyOnMonitoredItem(functor);
    }
    protected _on_RepublishRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as RepublishRequest;
        assert(request instanceof RepublishRequest);

        this._apply_on_Subscription(
            RepublishResponse,
            message,
            channel,
            async (
                _session: ServerSession,
                subscription: Subscription,
                sendResponse: (response: Response) => void,
                sendError: (statusCode: StatusCode) => void
            ) => {
                // update diagnostic counter
                subscription.subscriptionDiagnostics.republishRequestCount += 1;
                subscription.subscriptionDiagnostics.republishMessageRequestCount += 1;

                const retransmitSequenceNumber = request.retransmitSequenceNumber;
                const notificationMessage = subscription.getMessageForSequenceNumber(retransmitSequenceNumber);

                if (!notificationMessage) {
                    return sendError(StatusCodes.BadMessageNotAvailable);
                }
                const response = new RepublishResponse({
                    notificationMessage,
                    responseHeader: {
                        serviceResult: StatusCodes.Good
                    }
                });
                // update diagnostic counter
                subscription.subscriptionDiagnostics.republishMessageCount += 1;

                sendResponse(response);
            }
        );
    }

    // Bad_NothingToDo
    // Bad_TooManyOperations
    // Bad_SubscriptionIdInvalid
    // Bad_MonitoringModeInvalid
    protected _on_SetMonitoringModeRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as SetMonitoringModeRequest;
        assert(request instanceof SetMonitoringModeRequest);

        this._apply_on_Subscription(
            SetMonitoringModeResponse,
            message,
            channel,
            async (
                _session: ServerSession,
                subscription: Subscription,
                sendResponse: (response: Response) => void,
                sendError: (statusCode: StatusCode) => void
            ) => {
                /* c8 ignore start */
                if (!request.monitoredItemIds || request.monitoredItemIds.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }
                /* c8 ignore stop */

                /* c8 ignore start */
                if (this.engine.serverCapabilities.operationLimits.maxMonitoredItemsPerCall > 0) {
                    if (request.monitoredItemIds.length > this.engine.serverCapabilities.operationLimits.maxMonitoredItemsPerCall) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }
                /* c8 ignore stop */
                const monitoringMode = request.monitoringMode;

                if (!isMonitoringModeValid(monitoringMode)) {
                    return sendError(StatusCodes.BadMonitoringModeInvalid);
                }

                const results = request.monitoredItemIds.map((monitoredItemId) => {
                    const monitoredItem = subscription.getMonitoredItem(monitoredItemId);
                    if (!monitoredItem) {
                        return StatusCodes.BadMonitoredItemIdInvalid;
                    }
                    const statusCode = monitoredItem.setMonitoringMode(monitoringMode);
                    return statusCode;
                });
                // an item that starts sampling is watched by a session worker's engine before the client hears of it
                const ready = this.engine.monitoredItemsReady();
                if (ready) {
                    await ready;
                }

                const response = new SetMonitoringModeResponse({
                    results
                });
                sendResponse(response);
            }
        );
    }

    // _on_TranslateBrowsePathsToNodeIds service
    protected _on_TranslateBrowsePathsToNodeIdsRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as TranslateBrowsePathsToNodeIdsRequest;
        assert(request instanceof TranslateBrowsePathsToNodeIdsRequest);

        this._apply_on_SessionObject(
            TranslateBrowsePathsToNodeIdsResponse,
            message,
            channel,
            async (
                session: ServerSession,
                sendResponse: (response: Response) => void,
                sendError: (statusCode: StatusCode) => void
            ) => {
                if (!request.browsePaths || request.browsePaths.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }
                if (this.engine.serverCapabilities.operationLimits.maxNodesPerTranslateBrowsePathsToNodeIds > 0) {
                    if (
                        request.browsePaths.length >
                        this.engine.serverCapabilities.operationLimits.maxNodesPerTranslateBrowsePathsToNodeIds
                    ) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }

                this.engine
                    .translateBrowsePaths(request.browsePaths, session.sessionContext)
                    .then((browsePathsResults) => {
                        const response = new TranslateBrowsePathsToNodeIdsResponse({
                            diagnosticInfos: null,
                            results: browsePathsResults
                        });
                        sendResponse(response);
                    })
                    .catch((_err) => {
                        sendError(StatusCodes.BadInternalError);
                    });
            }
        );
    }

    // Call Service Result Codes
    // Symbolic Id Description
    // Bad_NothingToDo       See Table 165 for the description of this result code.
    // Bad_TooManyOperations See Table 165 for the description of this result code.
    //
    protected _on_CallRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as CallRequest;
        assert(request instanceof CallRequest);

        this._apply_on_SessionObject(
            CallResponse,
            message,
            channel,
            (session: ServerSession, sendResponse: (response: Response) => void, sendError: (statusCode: StatusCode) => void) => {
                if (!request.methodsToCall || request.methodsToCall.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }

                // the MaxNodesPerMethodCall Property indicates the maximum size of the methodsToCall array when
                // a Client calls the Call Service.
                let maxNodesPerMethodCall = this.engine.serverCapabilities.operationLimits.maxNodesPerMethodCall;
                maxNodesPerMethodCall = maxNodesPerMethodCall <= 0 ? 1000 : maxNodesPerMethodCall;
                if (request.methodsToCall.length > maxNodesPerMethodCall) {
                    return sendError(StatusCodes.BadTooManyOperations);
                }

                // a fresh per-call context, never session.sessionContext itself: see
                // SessionContext#withRequestHeader for why that instance must stay untouched.
                // A context an application substituted that is not a SessionContext is used as is
                // (its method handlers then see no RequestHeader).
                const sessionContext = session.sessionContext;
                const context =
                    sessionContext instanceof SessionContext
                        ? sessionContext.withRequestHeader(request.requestHeader)
                        : sessionContext;
                this.engine
                    .call(context, request.methodsToCall)
                    .then((results) => {
                        const stringTable: string[] = [];
                        const response = new CallResponse({
                            results: results.map(({ diagnosticInfo: _, statusText: __, ...result }: MethodResult) => result),
                            diagnosticInfos: callResultDiagnosticInfos(
                                request.requestHeader.returnDiagnostics,
                                results,
                                stringTable
                            )
                        });
                        if (stringTable.length > 0) {
                            response.responseHeader.stringTable = stringTable;
                        }
                        filterDiagnosticInfo(request.requestHeader.returnDiagnostics, response);
                        sendResponse(response);
                    })
                    .catch((_err) => {
                        sendError(StatusCodes.BadInternalError);
                    });
            }
        );
    }

    protected _on_RegisterNodesRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as RegisterNodesRequest;
        assert(request instanceof RegisterNodesRequest);

        this._apply_on_SessionObject(
            RegisterNodesResponse,
            message,
            channel,
            (session: ServerSession, sendResponse: (response: Response) => void, sendError: (statusCode: StatusCode) => void) => {
                if (!request.nodesToRegister || request.nodesToRegister.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }
                if (this.engine.serverCapabilities.operationLimits.maxNodesPerRegisterNodes > 0) {
                    if (request.nodesToRegister.length > this.engine.serverCapabilities.operationLimits.maxNodesPerRegisterNodes) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }
                // A list of NodeIds which the Client shall use for subsequent access operations. The
                // size and order of this list matches the size and order of the nodesToRegister
                // request parameter.
                // The Server may return the NodeId from the request or a new (an alias) NodeId. It
                // is recommended that the Server return a numeric NodeIds for aliasing.
                // In case no optimization is supported for a Node, the Server shall return the
                // NodeId from the request.
                const registeredNodeIds = request.nodesToRegister.map((nodeId) => session.registerNode(nodeId));

                const response = new RegisterNodesResponse({
                    registeredNodeIds
                });
                sendResponse(response);
            }
        );
    }

    protected _on_UnregisterNodesRequest(message: Message, channel: ServerSecureChannelLayer): void {
        const request = message.request as UnregisterNodesRequest;
        assert(request instanceof UnregisterNodesRequest);

        this._apply_on_SessionObject(
            UnregisterNodesResponse,
            message,
            channel,
            (session: ServerSession, sendResponse: (response: Response) => void, sendError: (statusCode: StatusCode) => void) => {
                request.nodesToUnregister = request.nodesToUnregister || [];

                if (!request.nodesToUnregister || request.nodesToUnregister.length === 0) {
                    return sendError(StatusCodes.BadNothingToDo);
                }

                if (this.engine.serverCapabilities.operationLimits.maxNodesPerRegisterNodes > 0) {
                    if (
                        request.nodesToUnregister.length > this.engine.serverCapabilities.operationLimits.maxNodesPerRegisterNodes
                    ) {
                        return sendError(StatusCodes.BadTooManyOperations);
                    }
                }

                request.nodesToUnregister.map((nodeId: NodeId) => session.unRegisterNode(nodeId));

                const response = new UnregisterNodesResponse({});
                sendResponse(response);
            }
        );
    }

    /* c8 ignore start */
    protected _on_Cancel(message: Message, channel: ServerSecureChannelLayer): void {
        g_sendError(channel, message, CancelResponse, StatusCodes.BadServiceUnsupported);
    }
    /* c8 ignore stop */

    // NodeManagement Service Set Overview
    // This Service Set defines Services to add and delete AddressSpace Nodes and References between them. All added
    // Nodes continue to exist in the AddressSpace even if the Client that created them disconnects from the Server.
    //
    /* c8 ignore start */
    protected _on_AddNodes(message: Message, channel: ServerSecureChannelLayer): void {
        g_sendError(channel, message, AddNodesResponse, StatusCodes.BadServiceUnsupported);
    }
    /* c8 ignore stop */

    /* c8 ignore start */
    protected _on_AddReferences(message: Message, channel: ServerSecureChannelLayer): void {
        g_sendError(channel, message, AddReferencesResponse, StatusCodes.BadServiceUnsupported);
    }
    /* c8 ignore stop */

    /* c8 ignore start */
    protected _on_DeleteNodes(message: Message, channel: ServerSecureChannelLayer): void {
        g_sendError(channel, message, DeleteNodesResponse, StatusCodes.BadServiceUnsupported);
    }
    /* c8 ignore stop */

    /* c8 ignore start */
    protected _on_DeleteReferences(message: Message, channel: ServerSecureChannelLayer): void {
        g_sendError(channel, message, DeleteReferencesResponse, StatusCodes.BadServiceUnsupported);
    }
    /* c8 ignore stop */

    // Query Service
    /* c8 ignore start */
    protected _on_QueryFirst(message: Message, channel: ServerSecureChannelLayer): void {
        g_sendError(channel, message, QueryFirstResponse, StatusCodes.BadServiceUnsupported);
    }
    /* c8 ignore stop */

    /* c8 ignore start */
    protected _on_QueryNext(message: Message, channel: ServerSecureChannelLayer): void {
        g_sendError(channel, message, QueryNextResponse, StatusCodes.BadServiceUnsupported);
    }
    /* c8 ignore stop */

    /* c8 ignore start */
    protected _on_HistoryUpdate(message: Message, channel: ServerSecureChannelLayer): void {
        g_sendError(channel, message, HistoryUpdateResponse, StatusCodes.BadServiceUnsupported);
    }
    /* c8 ignore stop */

    private createEndpoint(
        port1: number,
        serverOptions: {
            defaultSecureTokenLifetime?: number;
            timeout?: number;
            host?: string;
            reusePort?: boolean;
            transportSettings?: IServerTransportSettings;
        }
    ): OPCUAServerEndPoint {
        const serverProvider = this.getProvider();
        const hasOpaqueKey = serverProvider instanceof OpaqueCertificateKeyPairProvider;

        // Give the endpoint its own DiskCertificateKeyPairProvider — a
        // separate instance from the server's own provider (see the
        // invalidation-semantics note below). A resolved provider
        // (passphrase-encrypted key) or an opaque one (HSM/KMS-held key) is
        // reused instead: neither can be rebuilt from files.
        const endpointProvider =
            serverProvider instanceof ResolvedCertificateKeyPairProvider || hasOpaqueKey
                ? serverProvider
                : new DiskCertificateKeyPairProvider(this.certificateFile, this.privateKeyFile);

        // add the tcp/ip endpoint with no security
        const endPoint = new OPCUAServerEndPoint({
            port: port1,
            host: serverOptions.host,
            reusePort: serverOptions.reusePort,
            certificateManager: this.serverCertificateManager,

            certificateKeyPairProvider: endpointProvider,
            additionalCertificateKeyPairProviders: this.#additionalCertificateProviders,

            defaultSecureTokenLifetime: serverOptions.defaultSecureTokenLifetime || 600000,
            timeout: serverOptions.timeout || 3 * 60 * 1000,

            maxConnections: this.maxConnectionsPerEndpoint,
            objectFactory: this.objectFactory,
            serverInfo: this.serverInfo,
            transportSettings: serverOptions.transportSettings
        });

        // Invalidation-semantics note: the fresh per-endpoint disk provider
        // matters because OPCUASecureObject#invalidateCachedCertificates()
        // (called directly, e.g. after a manual on-disk cert/key swap) only
        // invalidates the server's own provider, not any endpoint's — a
        // *shared* disk provider instance would leave the endpoint's own
        // OPCUAServerEndPoint#getCombinedCertificate() cache stale. Push
        // certificate management replaces the endpoint's provider via
        // endpoint.setCertificateProvider() when installing new cert paths.
        return endPoint;
    }

    private createEndpointDescriptions(
        serverOption: OPCUAServerOptions,
        endpointOptions: OPCUAServerEndpointOptions
    ): OPCUAServerEndPoint {
        /* c8 ignore start */
        if (!endpointOptions) {
            throw new Error("internal error");
        }
        /* c8 ignore stop */
        const hostname = getFullyQualifiedDomainName();
        endpointOptions.hostname = endpointOptions.hostname || hostname;
        endpointOptions.port = endpointOptions.port === undefined ? 26543 : endpointOptions.port;

        /* c8 ignore start */
        if (
            !Object.hasOwn(endpointOptions, "port") ||
            !Number.isFinite(endpointOptions.port) ||
            typeof endpointOptions.port !== "number"
        ) {
            throw new Error(
                "expecting a valid port (number) when specified. alternatively you can specify port:0 and node-opcua will choose the first available port"
            );
        }
        /* c8 ignore stop */

        const port = Number(endpointOptions.port || 0);

        // the listener settings of an `endpoints[]` entry win over the top-level ones,
        // which stay the fallback (and are the only source for the implicit endpoint)
        const endPoint = this.createEndpoint(port, {
            ...serverOption,
            host: endpointOptions.host ?? serverOption.host,
            reusePort: endpointOptions.reusePort ?? serverOption.reusePort
        });

        endpointOptions.alternateHostname = endpointOptions.alternateHostname || [];
        const alternateHostname = Array.isArray(endpointOptions.alternateHostname)
            ? endpointOptions.alternateHostname
            : [endpointOptions.alternateHostname];
        const allowAnonymous = endpointOptions.allowAnonymous === undefined ? true : !!endpointOptions.allowAnonymous;
        const userTokenTypes = resolveUserTokenTypes(endpointOptions.userTokenTypes, allowAnonymous);

        endPoint.addStandardEndpointDescriptions({
            allowAnonymous,
            securityModes: endpointOptions.securityModes,
            securityPolicies: endpointOptions.securityPolicies,

            hostname: endpointOptions.hostname,

            alternateHostname,

            disableDiscovery: !!endpointOptions.disableDiscovery,
            // xx                hostname,
            resourcePath: serverOption.resourcePath || "",

            advertisedEndpoints: endpointOptions.advertisedEndpoints,

            // undefined => addStandardEndpointDescriptions uses its defaults
            userTokenTypes,

            allowUnsecurePassword: endpointOptions.allowUnsecurePassword === true
        });
        return endPoint;
    }

    public async initializeCM(): Promise<void> {
        await super.initializeCM();
        await this.userCertificateManager.initialize();
        await this.#prepareCertificateForEachKeyFamily();
    }

    /**
     * The certificates of this server for the families of key that its first certificate does
     * not serve: one provider for each. The endpoints take them.
     */
    #additionalCertificateProviders: ICertificateChainProvider[] = [];

    /** the families of key ("rsa", "ec") of the security policies that the options ask for */
    #keyFamiliesOfConfiguredPolicies(): Set<"rsa" | "ec"> {
        const options = this.options;
        const lists: ((SecurityPolicy | SecurityPolicyDefinition)[] | undefined)[] = [
            ...(options.endpoints || []),
            ...(options.alternateEndpoints || [])
        ].map((endpointOptions) => endpointOptions.securityPolicies);
        if (!options.endpoints) {
            lists.push(options.securityPolicies);
        }
        return this.keyFamiliesOfSecurityPolicies(lists);
    }

    /**
     * A certificate for each family of key of the configured policies that the first certificate
     * does not serve (see `makeCertificatesForKeyFamilies`). Nothing is made for a server that
     * has its key from `certificateKeyPairProvider`.
     */
    async #prepareCertificateForEachKeyFamily(): Promise<void> {
        this.#additionalCertificateProviders = [];
        if (this.options.certificateKeyPairProvider) {
            return;
        }
        this.#additionalCertificateProviders = await this.makeCertificatesForKeyFamilies(this.#keyFamiliesOfConfiguredPolicies());
    }

    /**
     * Make again the providers of the certificates for the other families of key, from the
     * files of their slots, and give them to the endpoints. Push certificate management calls
     * it after ApplyChanges changed the certificate or the key of one of these slots: new
     * channels use the new pair, channels that are open keep theirs.
     * Part of an Experimental feature: see `eccSecurityPolicies`.
     * @internal
     */
    public async refreshAdditionalCertificateProviders(): Promise<void> {
        await this.#prepareCertificateForEachKeyFamily();
        for (const endpoint of this.endpoints) {
            endpoint.setAdditionalCertificateProviders(this.#additionalCertificateProviders);
        }
    }

    /** the engine the services run on, created once the endpoints can be described */
    protected abstract createEngine(options: ServerEngineOptions): E;
}

/** the OPC UA server, with its engine and address space in this thread */
export class OPCUAServer extends OPCUAServerCore<ServerEngine> {
    static defaultShutdownTimeout = 100; // 250 ms

    /**
     * if requestExactEndpointUrl is set to true the server will only accept createSession that have a endpointUrl that strictly matches
     * one of the provided endpoint.
     * This mean that if the server expose a endpoint with url such as opc.tcp://MYHOSTNAME:1234, client will not be able to reach the server
     * with the ip address of the server.
     * requestExactEndpointUrl = true => emulates the Prosys Server behavior
     * requestExactEndpointUrl = false => emulates the Unified Automation behavior.
     */
    static requestExactEndpointUrl: boolean = g_requestExactEndpointUrl;
    public static registry = new ObjectRegistry();
    public static fallbackSessionName = "Client didn't provide a meaningful sessionName ...";
    /**
     * the maximum number of subscription that can be created per server
     * @deprecated
     */
    public static deprecated_MAX_SUBSCRIPTION = 50;

    protected createEngine(options: ServerEngineOptions): ServerEngine {
        return new ServerEngine(options);
    }
}

const userIdentityTokenPasswordRemoved = (userIdentityToken?: UserIdentityToken): UserIdentityToken => {
    if (!userIdentityToken) return new AnonymousIdentityToken();
    const a = userIdentityToken.clone() as UserIdentityToken;
    // For Username/Password tokens the password shall not be included.
    if (a instanceof UserNameIdentityToken) {
        // remove password
        a.password = Buffer.from("*************", "ascii");
    }
    // An IssuedIdentityToken's tokenData is a bearer credential (e.g. a JWT): whoever holds it can
    // present it again. OPC 10000-2 v1.05.06 §4.14 warns that audit records may carry sensitive data, so it
    // is masked the same way as a password. X509 certificateData is public and stays.
    if (a instanceof IssuedIdentityToken) {
        a.tokenData = Buffer.from("*************", "ascii");
    }
    // if (a instanceof X509IdentityToken) {
    //     a.certificateData = Buffer.alloc(0);
    // }
    return a;
};

/**
 * The outcome of a rejected ActivateSession call, for its audit event.
 *
 * OPC 10000-4 v1.05.07 §6.5.6: the Session Service Set "shall generate audit Events for both successful and
 * failed Service invocations [...] The ActivateSession service shall generate
 * AuditActivateSessionEventType events or subtypes of it." On a rejected call the Session still
 * holds its previous identity (or none), so the token and the channel are those of the request.
 */
interface ActivateSessionAuditFailure {
    statusCode: StatusCode;
    /** the token of the request, null when the request carried none */
    userIdentityToken: UserIdentityToken | null;
    channel: ServerSecureChannelLayer;
}

/**
 * Raises the AuditActivateSessionEventType of one ActivateSession call (OPC 10000-5 v1.05.06 §6.4.10), for
 * its success or, with `failure`, for its rejection. `session` is null when the request named no
 * known Session: OPC 10000-5 v1.05.06 §6.4.7 "If no session context exists [...] the SessionId shall be null."
 */
function raiseAuditActivateSessionEventType(
    this: OPCUAServerCore,
    session: ServerSession | null | undefined,
    auditEntryId: string,
    failure?: ActivateSessionAuditFailure
) {
    if (this.isAuditing) {
        const userIdentityToken = failure ? failure.userIdentityToken : session?.userIdentityToken;
        const channelId = failure ? failure.channel.channelId : session?.channel?.channelId;
        this.raiseEvent("AuditActivateSessionEventType", {
            /* part 5 -  6.4.3 AuditEventType */
            actionTimeStamp: { dataType: "DateTime", value: new Date() },
            status: { dataType: "Boolean", value: !failure },
            severity: { dataType: "UInt16", value: failure ? AUDIT_SEVERITY_SECURITY_FAILURE : AUDIT_SEVERITY_INFO },

            // OPC 10000-4 v1.05.07 §6.5.6: "For the failure case the Message for Events of this type should
            // include a description of why the Service failed."
            ...(failure
                ? {
                      message: {
                          dataType: "LocalizedText",
                          value: { text: `ActivateSession rejected: ${failure.statusCode.name}` }
                      }
                  }
                : {}),

            serverId: { dataType: "String", value: this.serverInfo.applicationUri || "" },

            // ClientAuditEntryId contains the human-readable AuditEntryId defined in Part 3.
            clientAuditEntryId: { dataType: "String", value: auditEntryId },

            // The ClientUserId identifies the user of the client requesting an action.
            // The ClientUserId can be obtained from the UserIdentityToken passed in the
            // ActivateSession call.
            clientUserId: { dataType: "String", value: getClientUserIdForAudit(userIdentityToken) },

            sourceName: { dataType: "String", value: "Session/ActivateSession" },

            /* part 5 - 6.4.7 AuditSessionEventType */
            sessionId: { dataType: "NodeId", value: session ? session.nodeId : new NodeId() },

            /* part 5 - 6.4.10 AuditActivateSessionEventType */
            clientSoftwareCertificates: {
                arrayType: VariantArrayType.Array,
                dataType: "ExtensionObject" /* SignedSoftwareCertificate */,
                value: []
            },
            // UserIdentityToken reflects the userIdentityToken parameter of the ActivateSession
            // Service call.
            // For Username/Password tokens the password should NOT be included.
            userIdentityToken: {
                dataType: "ExtensionObject" /*  UserIdentityToken */,
                value: userIdentityTokenPasswordRemoved(userIdentityToken ?? undefined)
            },

            // SecureChannelId shall uniquely identify the SecureChannel. The application shall
            // use the same identifier in all AuditEvents related to the Session Service Set
            // (AuditCreateSessionEventType, AuditActivateSessionEventType and their subtypes) and
            // the SecureChannel Service Set (AuditChannelEventType and its subtypes).
            secureChannelId: {
                dataType: "String",
                value: channelId?.toString() ?? ""
            }
        });
    }
}

export interface RaiseEventAuditEventData extends RaiseEventData {
    actionTimeStamp: PseudoVariantDateTime;
    status: PseudoVariantBoolean;
    serverId: PseudoVariantString;
    /**
     * ClientAuditEntryId contains the human-readable AuditEntryId defined in Part 3.
     */
    clientAuditEntryId: PseudoVariantString;
    /**
     * The ClientUserId identifies the user of the client requesting an action. The ClientUserId can be
     * obtained from the UserIdentityToken passed in the ActivateSession call.
     */
    clientUserId: PseudoVariantString;
    sourceName: PseudoVariantString;
}

export interface RaiseEventAuditUpdateMethodEventData extends RaiseEventAuditEventData {
    methodId: PseudoVariantNodeId;
    inputArguments: PseudoVariant | Variant | UAEventType | undefined;
}

export interface RaiseEventAuditConditionCommentEventData extends RaiseEventAuditUpdateMethodEventData {
    eventId: PseudoVariantByteString;
    comment: PseudoVariantLocalizedText;
}

export interface RaiseEventAuditSessionEventData extends RaiseEventAuditEventData {
    /**
     *  part 5 - 6.4.7 AuditSessionEventType
     */
    sessionId: PseudoVariantNodeId;
}

export interface RaiseEventAuditCreateSessionEventData extends RaiseEventAuditSessionEventData {
    sessionId: PseudoVariantNodeId;
    /**
     *  part 5 - 6.4.8 AuditCreateSessionEventType
     *  SecureChannelId shall uniquely identify the SecureChannel.
     *  The application shall use the same identifier in
     *  all AuditEvents related to the Session Service Set (AuditCreateSessionEventType, AuditActivateSessionEventType
     *  and their subtypes) and the SecureChannel Service Set (AuditChannelEventType and its subtype
     */
    secureChannelId: PseudoVariantString;
    revisedSessionTimeout: PseudoVariantDuration;
    clientCertificate: PseudoVariantByteString;
    clientCertificateThumbprint: PseudoVariantString;
}

export interface RaiseEventAuditActivateSessionEventData extends RaiseEventAuditSessionEventData {
    /**
     * part 5 - 6.4.10 AuditActivateSessionEventType
     */
    clientSoftwareCertificates: PseudoVariantExtensionObjectArray;
    /**
     * UserIdentityToken reflects the userIdentityToken parameter of the ActivateSession Service call.
     * For Username/Password tokens the password should NOT be included.
     */
    userIdentityToken: PseudoVariantExtensionObject;
    /**
     * SecureChannelId shall uniquely identify the SecureChannel. The application shall use the same identifier
     * in all AuditEvents related to the Session Service Set (AuditCreateSessionEventType,
     * AuditActivateSessionEventType and their subtypes) and the SecureChannel Service Set
     * (AuditChannelEventType and its subtypes).
     */
    secureChannelId: PseudoVariantString;
}

export interface RaiseEventTransitionEventData extends RaiseEventData {}

export interface RaiseEventAuditUrlMismatchEventTypeData extends RaiseEventData {
    endpointUrl: PseudoVariantString;
}

/**
 * The SourceName for Events of this type shall be “Security/Certificate”.
 */
export interface RaiseAuditCertificateEventData extends RaiseEventData {
    certificate: PseudoVariantByteString;
    sourceName: PseudoVariantStringPredefined<"Security/Certificate">;
}

/**
 * This EventType inherits all Properties of the AuditCertificateEventType.
 * Either the InvalidHostname or InvalidUri shall be provided.
 */
export interface RaiseAuditCertificateDataMismatchEventData extends RaiseAuditCertificateEventData {
    /**
     * InvalidHostname is the string that represents the host name passed in as part of the URL
     * that is found to be invalid. If the host name was not invalid it can be null.
     */
    invalidHostname: PseudoVariantString;
    /*
     * InvalidUri is the URI that was passed in and found to not match what is contained in
     * the certificate. If the URI was not invalid it can be null.
     */
    invalidUri: PseudoVariantString;
}
export interface RaiseAuditCertificateUntrustedEventData extends RaiseAuditCertificateEventData {}
/**
 * This EventType inherits all Properties of the AuditCertificateEventType.
 *
 * The SourceName for Events of this type shall be “Security/Certificate”.
 *
 * The Message Variable shall include a description of why the certificate was expired
 * (i.e. time before start or time after end).
 *
 * There are no additional Properties defined for this EventType.
 *
 */
export interface RaiseAuditCertificateExpiredEventData extends RaiseAuditCertificateEventData {}
/**
 * This EventType inherits all Properties of the AuditCertificateEventType.
 *
 * The SourceName for Events of this type shall be “Security/Certificate”.
 *
 * The Message shall include a description of why the certificate is invalid.
 *
 * There are no additional Properties defined for this EventType.
 */
export interface RaiseAuditCertificateInvalidEventData extends RaiseAuditCertificateEventData {}
/**
 * This EventType inherits all Properties of the AuditCertificateEventType.
 *
 * The SourceName for Events of this type shall be “Security/Certificate”.
 *
 * The Message Variable shall include a description of why the certificate is not trusted.
 * If a trust chain is involved then the certificate that failed in the trust chain should be described.
 * There are no additional Properties defined for this EventType.
 */
export interface RaiseAuditCertificateUntrustedEventData extends RaiseAuditCertificateEventData {}
/**
 * This EventType inherits all Properties of the AuditCertificateEventType.
 *
 * The SourceName for Events of this type shall be “Security/Certificate”.
 *
 * The Message Variable shall include a description of why the certificate is revoked
 * (was the revocation list unavailable or was the certificate on the list).
 *
 *  There are no additional Properties defined for this EventType.
 */
export interface RaiseAuditCertificateRevokedEventData extends RaiseAuditCertificateEventData {
    sourceName: PseudoVariantStringPredefined<"Security/Certificate">;
}
/**
 * This EventType inherits all Properties of the AuditCertificateEventType.
 *
 * The SourceName for Events of this type shall be “Security/Certificate”.
 *
 * The Message Variable shall include a description of misuse of the certificate.
 *
 * There are no additional Properties defined for this EventType
 */
export interface RaiseAuditCertificateMismatchEventData extends RaiseAuditCertificateEventData {}

const opts = { multiArgs: false };
OPCUAServerCore.prototype.initialize = withCallback(OPCUAServerCore.prototype.initialize, opts);
OPCUAServerCore.prototype.shutdown = withCallback(OPCUAServerCore.prototype.shutdown, opts);
