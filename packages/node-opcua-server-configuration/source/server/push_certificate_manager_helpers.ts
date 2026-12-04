/**
 * @module node-opcua-server-configuration
 */

import fs from "node:fs";
import {
    type AddressSpace,
    type ISessionContext,
    instantiateCertificateExpirationAlarm,
    type UACertificateExpirationAlarmEx,
    type UACertificateGroup,
    type UAMethod,
    type UAServerConfiguration,
    type UATrustList
} from "node-opcua-address-space";
import { EventNotifierFlags, type UAObject, type UAVariable } from "node-opcua-address-space-base";
import type { ByteString, UAString } from "node-opcua-basic-types";
import type { CertificateManager } from "node-opcua-certificate-manager";
import { ObjectIds, ObjectTypeIds } from "node-opcua-constants";
import { type Certificate, exploreCertificate } from "node-opcua-crypto";
import { AccessRestrictionsFlag, BrowseDirection, coerceQualifiedName, NodeClass } from "node-opcua-data-model";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import { NodeId, resolveNodeId, sameNodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import type { CallMethodResultOptions } from "node-opcua-types";
import { DataType, type Variant, VariantArrayType } from "node-opcua-variant";

import type { CreateSigningRequestResult, PushCertificateManager } from "../push_certificate_manager.js";
import { markSharedTrustListStore } from "./application_setup.js";
import { type CertificateChangeEvents, installCertificateFileWatcher } from "./install_certificate_file_watcher.js";
import { installAccessRestrictionOnTrustList, promoteTrustList } from "./promote_trust_list.js";
import { groupCertificateFiles, listGroupCertificates } from "./push_certificate_manager/get_certificates.js";
import { certificateTypeEntryOfSlot, certificateTypesForKey } from "./push_certificate_manager/key_certificate_types.js";
import {
    PushCertificateManagerServerImpl,
    type PushCertificateManagerServerOptions
} from "./push_certificate_manager_server_impl.js";
import { rolePermissionAdminOnly, rolePermissionRestricted } from "./roles_and_permissions.js";
import { hasEncryptedChannel, hasExpectedUserAccess } from "./tools.js";

const debugLog = make_debugLog("ServerConfiguration");
const doDebug = checkDebugFlag("ServerConfiguration");
const warningLog = make_warningLog("ServerConfiguration");
const errorLog = make_errorLog("ServerConfiguration");

function expected(variant: Variant | undefined, dataType: DataType, variantArrayType: VariantArrayType): boolean {
    if (!variant) {
        return false;
    }
    if (variant.dataType !== dataType) {
        return false;
    }
    if (variant.arrayType !== variantArrayType) {
        return false;
    }
    return true;
}

function getPushCertificateManager(method: UAMethod): PushCertificateManager | null {
    const serverConfiguration = method.addressSpace.rootFolder.objects.server.getChildByName("ServerConfiguration");
    const serverConfigurationPriv = serverConfiguration as unknown as UAServerConfigurationPriv;
    if (serverConfigurationPriv.$pushCertificateManager) {
        return serverConfigurationPriv.$pushCertificateManager;
    }
    // throw new Error("Cannot find pushCertificateManager object");
    return null;
}

async function _createSigningRequest(
    this: UAMethod,
    inputArguments: Variant[],
    context: ISessionContext
): Promise<CallMethodResultOptions> {
    const certificateGroupIdVariant = inputArguments[0];
    const certificateTypeIdVariant = inputArguments[1];
    const subjectNameVariant = inputArguments[2];
    const regeneratePrivateKeyVariant = inputArguments[3];
    const nonceVariant = inputArguments[4];

    if (!expected(certificateGroupIdVariant, DataType.NodeId, VariantArrayType.Scalar)) {
        warningLog("expecting an NodeId for certificateGroupId - 0");
        return { statusCode: StatusCodes.BadInvalidArgument };
    }
    if (!expected(certificateTypeIdVariant, DataType.NodeId, VariantArrayType.Scalar)) {
        warningLog("expecting an NodeId for certificateTypeId - 1");
        return { statusCode: StatusCodes.BadInvalidArgument };
    }
    if (!expected(subjectNameVariant, DataType.String, VariantArrayType.Scalar)) {
        warningLog("expecting an String for subjectName - 2");
        return { statusCode: StatusCodes.BadInvalidArgument };
    }
    if (!expected(regeneratePrivateKeyVariant, DataType.Boolean, VariantArrayType.Scalar)) {
        warningLog("expecting an Boolean for regeneratePrivateKey - 3");
        return { statusCode: StatusCodes.BadInvalidArgument };
    }
    if (!expected(nonceVariant, DataType.ByteString, VariantArrayType.Scalar)) {
        warningLog("expecting an ByteString for nonceVariant - 4");
        return { statusCode: StatusCodes.BadInvalidArgument };
    }

    if (!hasEncryptedChannel(context)) {
        return { statusCode: StatusCodes.BadSecurityModeInsufficient };
    }

    if (!hasExpectedUserAccess(context)) {
        return { statusCode: StatusCodes.BadUserAccessDenied };
    }

    const certificateGroupId = certificateGroupIdVariant.value as NodeId;
    const certificateTypeId = certificateTypeIdVariant.value as NodeId;
    const subjectName = subjectNameVariant.value as string;
    const regeneratePrivateKey = regeneratePrivateKeyVariant.value as boolean;
    const nonce = nonceVariant.value as Buffer;

    const pushCertificateManager = getPushCertificateManager(this);
    if (!pushCertificateManager) {
        return { statusCode: StatusCodes.BadNotImplemented };
    }
    const result: CreateSigningRequestResult = await pushCertificateManager.createSigningRequest(
        certificateGroupId,
        certificateTypeId,
        subjectName,
        regeneratePrivateKey,
        nonce
    );

    if (result.statusCode.isNotGood()) {
        return { statusCode: result.statusCode };
    }

    const callMethodResult = {
        outputArguments: [
            {
                dataType: DataType.ByteString,
                value: result.certificateSigningRequest
            }
        ],
        statusCode: result.statusCode
    };
    return callMethodResult;
}

async function _updateCertificate(
    this: UAMethod,
    inputArguments: Variant[],
    context: ISessionContext
): Promise<CallMethodResultOptions> {
    const certificateGroupId: NodeId = inputArguments[0].value as NodeId;
    const certificateTypeId: NodeId = inputArguments[1].value as NodeId;
    const certificate: Buffer = inputArguments[2].value as Buffer;
    const issuerCertificates: Buffer[] = inputArguments[3].value as Buffer[];
    const privateKeyFormat: UAString = inputArguments[4].value as UAString;
    const privateKey: Buffer = inputArguments[5].value as ByteString;

    // This Method requires an encrypted channel and that the Client provides credentials with
    // administrative rights on the Server
    if (!hasEncryptedChannel(context)) {
        return { statusCode: StatusCodes.BadSecurityModeInsufficient };
    }
    if (!hasExpectedUserAccess(context)) {
        return { statusCode: StatusCodes.BadUserAccessDenied };
    }

    if (privateKeyFormat && privateKeyFormat !== "" && privateKeyFormat.toLowerCase() !== "pem") {
        errorLog(`_updateCertificate: Invalid PEM format requested ${privateKeyFormat}`);
        return { statusCode: StatusCodes.BadInvalidArgument };
    }

    const pushCertificateManager = getPushCertificateManager(this);
    if (!pushCertificateManager) {
        return { statusCode: StatusCodes.BadNotImplemented };
    }

    const result = await pushCertificateManager.updateCertificate(
        certificateGroupId,
        certificateTypeId,
        certificate,
        issuerCertificates,
        privateKeyFormat,
        privateKey
    );

    // todo   raise a CertificateUpdatedAuditEventType

    if (result.statusCode.isNotGood()) {
        return { statusCode: result.statusCode };
    }
    const callMethodResult = {
        outputArguments: [
            {
                dataType: DataType.Boolean,
                value: result.applyChangesRequired ?? false
            }
        ],
        statusCode: result.statusCode
    };
    return callMethodResult;
}

async function _getRejectedList(
    this: UAMethod,
    _inputArguments: Variant[],
    context: ISessionContext
): Promise<CallMethodResultOptions> {
    if (!hasEncryptedChannel(context)) {
        return { statusCode: StatusCodes.BadSecurityModeInsufficient };
    }
    if (!hasExpectedUserAccess(context)) {
        return { statusCode: StatusCodes.BadUserAccessDenied };
    }

    const pushCertificateManager = getPushCertificateManager(this);
    if (!pushCertificateManager) {
        return { statusCode: StatusCodes.BadNotImplemented };
    }

    const result = await pushCertificateManager.getRejectedList();

    if (result.statusCode.isNotGood()) {
        return { statusCode: result.statusCode };
    }

    return {
        outputArguments: [
            {
                arrayType: VariantArrayType.Array,
                dataType: DataType.ByteString,
                value: result.certificates
            }
        ],
        statusCode: StatusCodes.Good
    };
}

async function _getCertificates(
    this: UAMethod,
    inputArguments: Variant[],
    context: ISessionContext
): Promise<CallMethodResultOptions> {
    const certificateGroupIdVariant = inputArguments[0];
    if (!expected(certificateGroupIdVariant, DataType.NodeId, VariantArrayType.Scalar)) {
        warningLog("expecting an NodeId for certificateGroupId - 0");
        return { statusCode: StatusCodes.BadInvalidArgument };
    }
    if (!hasEncryptedChannel(context)) {
        return { statusCode: StatusCodes.BadSecurityModeInsufficient };
    }
    if (!hasExpectedUserAccess(context)) {
        return { statusCode: StatusCodes.BadUserAccessDenied };
    }

    const pushCertificateManager = getPushCertificateManager(this);
    if (!pushCertificateManager) {
        return { statusCode: StatusCodes.BadNotImplemented };
    }

    const result = await pushCertificateManager.getCertificates(certificateGroupIdVariant.value as NodeId);
    if (result.statusCode.isNotGood()) {
        return { statusCode: result.statusCode };
    }
    return {
        outputArguments: [
            {
                arrayType: VariantArrayType.Array,
                dataType: DataType.NodeId,
                value: result.certificateTypeIds ?? []
            },
            {
                arrayType: VariantArrayType.Array,
                dataType: DataType.ByteString,
                value: result.certificates ?? []
            }
        ],
        statusCode: StatusCodes.Good
    };
}

async function _applyChanges(
    this: UAMethod,
    _inputArguments: Variant[],
    context: ISessionContext
): Promise<CallMethodResultOptions> {
    // This Method requires an encrypted channel and that the Client provide credentials with
    // administrative rights on the Server.
    if (!hasEncryptedChannel(context)) {
        return { statusCode: StatusCodes.BadSecurityModeInsufficient };
    }
    if (!hasExpectedUserAccess(context)) {
        return { statusCode: StatusCodes.BadUserAccessDenied };
    }

    const pushCertificateManager = getPushCertificateManager(this);
    if (!pushCertificateManager) {
        return { statusCode: StatusCodes.BadNotImplemented };
    }
    const statusCode = await pushCertificateManager.applyChanges(context);
    return { statusCode };
}

/**
 * Gives the CertificateExpired alarm of a certificate group the certificate of the group that
 * expires first, and sets the CertificateType property of the alarm to the type of that certificate.
 * A group with no certificate leaves the alarm as it is.
 * @param allowedTypes the certificate types of the group, used to choose the type of an RSA certificate
 */
export function updateCertificateExpiredAlarm(
    certificateGroup: UACertificateGroup,
    certificateManager: CertificateManager,
    allowedTypes?: NodeId[]
): void {
    const certificateExpired = certificateGroup.getComponentByName("CertificateExpired");
    if (!certificateExpired) {
        return;
    }
    const entries = listGroupCertificates(certificateManager, allowedTypes);
    let first: { certificateTypeId: NodeId; certificate: Certificate } | undefined;
    let firstEnd = Number.POSITIVE_INFINITY;
    for (const entry of entries) {
        const end = exploreCertificate(entry.certificate).tbsCertificate.validity.notAfter.getTime();
        if (!first || end < firstEnd) {
            first = entry;
            firstEnd = end;
        }
    }
    if (!first) {
        return;
    }
    const certificateExpiredEx = certificateExpired as unknown as UACertificateExpirationAlarmEx;
    // The type is written first: the alarm reads the certificate when it sets its state.
    certificateExpiredEx.certificateType?.setValueFromSource({ dataType: DataType.NodeId, value: first.certificateTypeId });
    certificateExpiredEx.setCertificate(first.certificate);
}

function bindCertificateGroup(
    certificateGroup: UACertificateGroup,
    certificateManager?: CertificateManager,
    allowedTypes?: NodeId[]
) {
    if (certificateManager) {
        // The first certificate and the certificate of each other slot that exists now.
        // A slot that gets its file later is read by the timer.
        const changeDetector = certificateGroup as UAObject<CertificateChangeEvents>;
        groupCertificateFiles(certificateManager).forEach((certificateFile, index) => {
            if (index === 0 || fs.existsSync(certificateFile)) {
                installCertificateFileWatcher(changeDetector, certificateFile);
            }
        });
        changeDetector.on("certificateChange", () => {
            /* c8 ignore next */
            doDebug && debugLog("detecting certificate change");
            updateCertificateAlarm();
        });
    }

    function updateCertificateAlarm() {
        try {
            /* c8 ignore next */
            doDebug && debugLog("updateCertificateAlarm", certificateGroup.browseName.toString());
            if (certificateManager) {
                updateCertificateExpiredAlarm(certificateGroup, certificateManager, allowedTypes);
            }
        } catch (err) {
            warningLog("updateCertificateAlarm Error", (err as Error).message);
        }
    }

    const addressSpace = certificateGroup.addressSpace;
    if (!certificateManager) {
        return;
    }
    const trustList = certificateGroup.getComponentByName("TrustList");
    if (trustList) {
        (trustList as unknown as { $$certificateManager: CertificateManager }).$$certificateManager = certificateManager;
    }
    const certificateExpired = certificateGroup.getComponentByName("CertificateExpired");
    if (certificateExpired) {
        (
            certificateExpired as unknown as UACertificateExpirationAlarmEx & { $$certificateManager: CertificateManager }
        ).$$certificateManager = certificateManager;
        // install alarm handling
        const timerId = setInterval(updateCertificateAlarm, 60 * 1000);
        addressSpace.registerShutdownTask(() => clearInterval(timerId));
        updateCertificateAlarm();
    }
}

function bindCertificateManager(addressSpace: AddressSpace, options: PushCertificateManagerServerOptions) {
    const serverConfiguration = addressSpace.rootFolder.objects.server.getChildByName(
        "ServerConfiguration"
    ) as UAServerConfiguration;

    if (options.applicationGroup && options.userTokenGroup) {
        markSharedTrustListStore(options.applicationGroup, options.userTokenGroup);
    }
    const defaultApplicationGroup = serverConfiguration.certificateGroups.getComponentByName(
        "DefaultApplicationGroup"
    ) as UACertificateGroup | null;
    if (defaultApplicationGroup) {
        bindCertificateGroup(defaultApplicationGroup, options.applicationGroup, options.applicationGroupCertificateTypes);
    }
    const defaultTokenGroup = serverConfiguration.certificateGroups.getComponentByName(
        "DefaultUserTokenGroup"
    ) as UACertificateGroup | null;
    if (defaultTokenGroup) {
        bindCertificateGroup(defaultTokenGroup, options.userTokenGroup, options.userTokenGroupCertificateTypes);
    }
}

function setNotifierOfChain(childObject: UAObject | null) {
    if (!childObject) {
        return;
    }
    const parentObject: UAObject | null = childObject.parent as UAObject | null;
    if (!parentObject) {
        return;
    }
    const notifierOf = childObject.findReferencesEx("HasNotifier", BrowseDirection.Inverse);
    if (notifierOf.length === 0) {
        childObject.addReference({
            referenceType: "HasNotifier",
            nodeId: parentObject.nodeId,
            isForward: false
        });
    }
    parentObject.setEventNotifier(parentObject.eventNotifier | EventNotifierFlags.SubscribeToEvents);
    if (parentObject.nodeId.namespace === 0 && parentObject.nodeId.value === ObjectIds.Server) {
        return;
    }
    setNotifierOfChain(parentObject);
}

export async function promoteCertificateGroup(certificateGroup: UACertificateGroup): Promise<void> {
    const trustList = certificateGroup.getChildByName("TrustList") as UATrustList;
    if (trustList) {
        await promoteTrustList(trustList);
    }
    if (!certificateGroup.certificateExpired) {
        const namespace = certificateGroup.addressSpace.getOwnNamespace();

        // certificateGroup.
        instantiateCertificateExpirationAlarm(namespace, "CertificateExpirationAlarmType", {
            browseName: coerceQualifiedName("0:CertificateExpired"),
            componentOf: certificateGroup,
            conditionSource: null,
            conditionOf: certificateGroup,
            inputNode: NodeId.nullNodeId,
            normalState: NodeId.nullNodeId,
            optionals: ["ExpirationLimit"],
            conditionName: "CertificateExpired",
            conditionClass: resolveNodeId("CertificateExpirationAlarmType")
        });
    }
    certificateGroup.setEventNotifier(EventNotifierFlags.SubscribeToEvents);
    setNotifierOfChain(certificateGroup);
}
interface UAServerConfigurationPriv extends UAServerConfiguration {
    $pushCertificateManager: PushCertificateManagerServerImpl;
}
/**
 * The value of the CertificateTypes property of DefaultApplicationGroup: what
 * CreateSigningRequest and UpdateCertificate accept for the group. It is the
 * list given for the group, or the type of the key in use followed by the type
 * of each other slot of the store that has a certificate.
 */
async function applicationCertificateTypes(options: PushCertificateManagerServerOptions): Promise<NodeId[]> {
    if (options.applicationGroupCertificateTypes) {
        return options.applicationGroupCertificateTypes;
    }
    const rsaType = [resolveNodeId(ObjectTypeIds.RsaSha256ApplicationCertificateType)];
    const applicationGroup = options.applicationGroup;
    if (!applicationGroup) {
        return rsaType;
    }
    let key: { type: string; namedCurve?: string } = applicationGroup.keyAlgorithm;
    try {
        key = await applicationGroup.getPrivateKeyDescription();
    } catch {
        // no key yet: the key that the store generates
    }
    const types = key.type === "ec" ? [...certificateTypesForKey(key)] : rsaType;
    for (const slot of applicationGroup.slots) {
        const entry = certificateTypeEntryOfSlot(slot.certificateType);
        if (slot.isDefault || !entry || types.some((t) => sameNodeId(t, entry.certificateTypeId))) {
            continue;
        }
        try {
            if ((await slot.getStatus()) === "empty") {
                continue;
            }
        } catch {
            continue;
        }
        types.push(entry.certificateTypeId);
    }
    return types;
}

export async function installPushCertificateManagement(
    addressSpace: AddressSpace,
    options: PushCertificateManagerServerOptions
): Promise<void> {
    addressSpace.installAlarmsAndConditionsService();

    const serverConfiguration = addressSpace.rootFolder.objects.server.getChildByName(
        "ServerConfiguration"
    ) as UAServerConfiguration;

    const serverConfigurationPriv = serverConfiguration as UAServerConfigurationPriv;
    if (serverConfigurationPriv.$pushCertificateManager) {
        /* c8 ignore next */
        doDebug && debugLog("PushCertificateManagement has already been installed");
        return;
    }

    const accessRestrictionFlag = AccessRestrictionsFlag.SigningRequired | AccessRestrictionsFlag.EncryptionRequired;

    function installAccessRestrictions(serverConfiguration: UAObject) {
        serverConfiguration.setRolePermissions(rolePermissionRestricted);
        serverConfiguration.setAccessRestrictions(AccessRestrictionsFlag.None);

        const applyName = serverConfiguration.getMethodByName("ApplyChanges");
        applyName?.setRolePermissions(rolePermissionAdminOnly);
        applyName?.setAccessRestrictions(AccessRestrictionsFlag.SigningRequired | AccessRestrictionsFlag.EncryptionRequired);

        const createSigningRequest = serverConfiguration.getMethodByName("CreateSigningRequest");
        createSigningRequest?.setRolePermissions(rolePermissionAdminOnly);
        createSigningRequest?.setAccessRestrictions(accessRestrictionFlag);

        const getRejectedList = serverConfiguration.getMethodByName("GetRejectedList");
        getRejectedList?.setRolePermissions(rolePermissionAdminOnly);
        getRejectedList?.setAccessRestrictions(accessRestrictionFlag);

        const getCertificates = serverConfiguration.getMethodByName("GetCertificates");
        getCertificates?.setRolePermissions(rolePermissionAdminOnly);
        getCertificates?.setAccessRestrictions(accessRestrictionFlag);

        const updateCertificate = serverConfiguration.getMethodByName("UpdateCertificate");
        updateCertificate?.setRolePermissions(rolePermissionAdminOnly);
        updateCertificate?.setAccessRestrictions(accessRestrictionFlag);

        const certificateGroups = serverConfiguration.getComponentByName("CertificateGroups");
        if (!certificateGroups) {
            return;
        }
        certificateGroups.setRolePermissions(rolePermissionRestricted);
        certificateGroups.setAccessRestrictions(AccessRestrictionsFlag.None);

        function installAccessRestrictionOnGroup(group: UAObject) {
            const trustList = group.getComponentByName("TrustList");
            if (trustList) {
                installAccessRestrictionOnTrustList(trustList);
            }
        }
        for (const group of certificateGroups.getComponents()) {
            group.setRolePermissions(rolePermissionAdminOnly);
            group.setAccessRestrictions(AccessRestrictionsFlag.SigningRequired | AccessRestrictionsFlag.EncryptionRequired);
            if (group.nodeClass === NodeClass.Object) {
                installAccessRestrictionOnGroup(group as UAObject);
            }
        }
    }
    // The standard nodeset has no GetCertificates method on the ServerConfiguration object:
    // make it from the optional method of ServerConfigurationType.
    function ensureGetCertificatesMethod(): void {
        if (serverConfiguration.getMethodByName("GetCertificates")) {
            return;
        }
        const serverConfigurationType = addressSpace.findObjectType("ServerConfigurationType");
        const getCertificatesDeclaration = serverConfigurationType?.getMethodByName("GetCertificates");
        if (!getCertificatesDeclaration) {
            warningLog("ServerConfigurationType has no GetCertificates method: the method is not added");
            return;
        }
        getCertificatesDeclaration.clone({ componentOf: serverConfiguration, namespace: serverConfiguration.namespace });
    }
    ensureGetCertificatesMethod();

    installAccessRestrictions(serverConfiguration);

    serverConfigurationPriv.$pushCertificateManager = new PushCertificateManagerServerImpl(options);

    serverConfiguration.supportedPrivateKeyFormats.setValueFromSource({
        arrayType: VariantArrayType.Array,
        dataType: DataType.String,
        value: ["PEM"]
    });

    function install_method_handle_on_type(addressSpace: AddressSpace): void {
        const serverConfigurationType = addressSpace.findObjectType(
            "ServerConfigurationType"
        ) as unknown as UAServerConfiguration | null;
        if (!serverConfigurationType || serverConfigurationType.createSigningRequest.isBound()) {
            return;
        }
        serverConfigurationType.createSigningRequest.bindMethod(_createSigningRequest);
        serverConfigurationType.getRejectedList.bindMethod(_getRejectedList);
        serverConfigurationType.updateCertificate.bindMethod(_updateCertificate);
        serverConfigurationType.applyChanges.bindMethod(_applyChanges);
        serverConfigurationType.getCertificates?.bindMethod(_getCertificates);
    }

    install_method_handle_on_type(addressSpace);

    serverConfiguration.createSigningRequest.bindMethod(_createSigningRequest);
    serverConfiguration.updateCertificate.bindMethod(_updateCertificate);
    serverConfiguration.getRejectedList.bindMethod(_getRejectedList);
    serverConfiguration.applyChanges?.bindMethod(_applyChanges);
    serverConfiguration.getCertificates?.bindMethod(_getCertificates);

    const cg = serverConfiguration.certificateGroups.getComponents();

    const defaultApplicationGroup = serverConfiguration.certificateGroups.getComponentByName("DefaultApplicationGroup");
    if (!defaultApplicationGroup) {
        return;
    }
    const certificateTypes = defaultApplicationGroup.getPropertyByName("CertificateTypes") as UAVariable;
    certificateTypes.setValueFromSource({
        dataType: DataType.NodeId,
        arrayType: VariantArrayType.Array,
        value: await applicationCertificateTypes(options)
    });

    const certificateGroupType = addressSpace.findObjectType("CertificateGroupType");
    if (!certificateGroupType) {
        return;
    }

    for (const certificateGroup of cg) {
        if (certificateGroup.nodeClass !== NodeClass.Object) {
            continue;
        }
        const o = certificateGroup as UAObject;
        if (!o.typeDefinitionObj.isSubtypeOf(certificateGroupType)) {
            continue;
        }
        await promoteCertificateGroup(certificateGroup as UACertificateGroup);
    }
    await bindCertificateManager(addressSpace, options);
}
