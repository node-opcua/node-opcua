import "mocha";
import { exploreCertificate } from "node-opcua-crypto/web";
import should from "should";
import { InMemoryCertificateKeyPairProvider } from "../source/in_memory_certificate_key_pair_provider.js";
import { selfSignedCertificateBackdateMs, selfSignedCertificateStartDate } from "../source/self_signed_certificate_start_date.js";

const oneMinute = 60 * 1000;

describe("start date of a self-signed certificate", () => {
    it("is 5 minutes before the date that is given", () => {
        const now = new Date("2026-12-03T10:00:00.000Z");
        should(selfSignedCertificateStartDate(now).toISOString()).eql("2026-12-03T09:55:00.000Z");
    });

    it("does not change the date that is given", () => {
        const now = new Date("2026-12-03T10:00:00.000Z");
        selfSignedCertificateStartDate(now);
        should(now.toISOString()).eql("2026-12-03T10:00:00.000Z");
    });

    it("is 5 minutes before the present time when no date is given", () => {
        const before = Date.now();
        const start = selfSignedCertificateStartDate().getTime();
        const after = Date.now();
        should(start >= before - selfSignedCertificateBackdateMs).eql(true);
        should(start <= after - selfSignedCertificateBackdateMs).eql(true);
    });

    it("gives a certificate of the in-memory provider that is valid from 5 minutes before its creation", async function () {
        this.timeout(Math.max(60000, this.timeout()));
        const provider = new InMemoryCertificateKeyPairProvider();
        await provider.ensureCertificateExists({
            applicationUri: "urn:test:start-date",
            subject: "/CN=StartDate/O=TestOrg",
            dns: ["localhost"],
            validity: 365
        });
        const { notBefore } = exploreCertificate(provider.getCertificate()).tbsCertificate.validity;
        // a certificate holds whole seconds: the date is rounded down
        const age = Date.now() - notBefore.getTime();
        should(age).be.within(4 * oneMinute + 50 * 1000, 6 * oneMinute);
    });
});
