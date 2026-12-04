import path from "node:path";
import { AddressSpace, type UACertificateExpirationAlarmEx, type UACertificateGroup } from "node-opcua-address-space";
import { generateAddressSpace } from "node-opcua-address-space/nodeJS.js";
import { CertificateManager } from "node-opcua-certificate-manager";
import { readCertificateChain } from "node-opcua-crypto";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { type NodeId, sameNodeId } from "node-opcua-nodeid";
import { nodesets } from "node-opcua-nodesets";
import should from "should";
import {
    eccCertificateTypes,
    installPushCertificateManagement,
    rsaCertificateTypesArray,
    updateCertificateExpiredAlarm
} from "../../dist/index.js";
import { initializeHelpers } from "../helpers/fake_certificate_authority.js";

const day = 24 * 60 * 60 * 1000;

describe("CertificateExpired alarm follows the certificate of the group that expires first", function (this: Mocha.Suite) {
    this.timeout(120000);

    let _folder: string;
    let counter = 0;
    let addressSpace: AddressSpace;

    before(async () => {
        await CertificateManager.disposeAll();
        _folder = await initializeHelpers("CEA", 1);
    });
    after(async () => {
        await CertificateManager.disposeAll();
        CertificateManager.checkAllDisposed();
    });
    afterEach(async () => {
        await addressSpace?.shutdown();
        addressSpace?.dispose();
    });

    /** a certificate that ends in `daysLeft` days */
    function validity(daysLeft: number) {
        return { startDate: new Date(Date.now() - (365 - daysLeft) * day), validity: 365 };
    }

    async function createFirst(manager: CertificateManager, daysLeft: number) {
        await manager.createSelfSignedCertificate({
            applicationUri: "urn:test:rsa",
            dns: ["localhost"],
            outputFile: path.join(manager.rootDir, "own/certs/certificate.pem"),
            subject: "/CN=rsa",
            ...validity(daysLeft)
        });
    }
    async function createSlot(manager: CertificateManager, daysLeft: number) {
        const slot = manager.getSlot("EccNistP256");
        should(slot).not.be.undefined();
        await slot?.createSelfSignedCertificate({
            applicationUri: "urn:test:ecc",
            subject: "CN=EccSlot",
            dns: [],
            ...validity(daysLeft)
        });
        return (await slot?.getCertificateChain())?.[0] as Buffer;
    }

    async function setup(firstDays: number, slotDays?: number) {
        const name = `application-${counter++}`;
        const applicationGroup = new CertificateManager({
            location: path.join(_folder, name),
            ...(slotDays === undefined ? {} : { slots: [{ certificateType: "EccNistP256" as const }] })
        });
        await applicationGroup.initialize();
        await createFirst(applicationGroup, firstDays);
        const firstCertificate = readCertificateChain(path.join(applicationGroup.rootDir, "own/certs/certificate.pem"))[0];
        let slotCertificate: Buffer | undefined;
        if (slotDays !== undefined) {
            slotCertificate = await createSlot(applicationGroup, slotDays);
        }
        addressSpace = AddressSpace.create();
        addressSpace.registerNamespace("Private");
        await generateAddressSpace(addressSpace, [nodesets.standard]);
        await installPushCertificateManagement(addressSpace, { applicationGroup, applicationUri: `urn:test:${name}` });
        const group = addressSpace.rootFolder.objects.server
            .getChildByName("ServerConfiguration")
            ?.getChildByName("CertificateGroups")
            ?.getChildByName("DefaultApplicationGroup") as UACertificateGroup;
        const alarm = group.getComponentByName("CertificateExpired") as unknown as UACertificateExpirationAlarmEx;
        // the alarm warns 14 days before the end of a certificate
        alarm.setExpirationLimit(14 * day);
        const update = () => updateCertificateExpiredAlarm(group, applicationGroup);
        update();
        return { applicationGroup, alarm, update, slotCertificate, firstCertificate };
    }

    const isActive = (alarm: UACertificateExpirationAlarmEx) => alarm.currentBranch().getActiveState();
    const typeOf = (alarm: UACertificateExpirationAlarmEx) => alarm.certificateType.readValue().value.value as NodeId;
    const isRsa = (t: NodeId) => rsaCertificateTypesArray.some((r) => sameNodeId(r, t));
    const p256 = eccCertificateTypes.EccNistP256ApplicationCertificateType;

    it("CEA-1 one RSA certificate near expiry: the alarm is active and gives the RSA type", async () => {
        const { alarm, firstCertificate } = await setup(5);
        should(isActive(alarm)).eql(true);
        should(alarm.getCertificate()?.toString("hex")).eql(firstCertificate.toString("hex"));
        should(isRsa(typeOf(alarm))).eql(true);
    });

    it("CEA-2 RSA long, P-256 slot near expiry: the alarm follows the P-256 certificate", async () => {
        const { alarm, slotCertificate } = await setup(300, 5);
        should(isActive(alarm)).eql(true);
        should(alarm.getCertificate()?.toString("hex")).eql(slotCertificate?.toString("hex"));
        should(sameNodeId(typeOf(alarm), p256)).eql(true);
    });

    it("CEA-3 RSA near expiry, P-256 slot long: the alarm follows the RSA certificate", async () => {
        const { alarm, firstCertificate } = await setup(5, 300);
        should(isActive(alarm)).eql(true);
        should(alarm.getCertificate()?.toString("hex")).eql(firstCertificate.toString("hex"));
        should(isRsa(typeOf(alarm))).eql(true);
    });

    it("CEA-4 the near-expiry slot certificate is replaced by a long one: the alarm follows the RSA certificate and is not active", async () => {
        const { alarm, update, applicationGroup, slotCertificate, firstCertificate } = await setup(100, 5);
        should(isActive(alarm)).eql(true);
        const renewed = await createSlot(applicationGroup, 300);
        should(renewed.toString("hex")).not.eql(slotCertificate?.toString("hex"));
        update();
        should(isActive(alarm)).eql(false);
        should(isRsa(typeOf(alarm))).eql(true);
        should(alarm.getCertificate()?.toString("hex")).eql(firstCertificate.toString("hex"));
    });

    it("CEA-5 both long: the alarm is not active and gives the type of the certificate that ends first", async () => {
        const { alarm, slotCertificate } = await setup(300, 200);
        should(isActive(alarm)).eql(false);
        should(alarm.getCertificate()?.toString("hex")).eql(slotCertificate?.toString("hex"));
        should(sameNodeId(typeOf(alarm), p256)).eql(true);
    });
});
