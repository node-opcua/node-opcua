import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import { type Certificate, readCertificate } from "node-opcua-crypto";
import { MessageSecurityMode } from "node-opcua-secure-channel";
import {
    AnonymousIdentityToken,
    IssuedIdentityToken,
    type UserIdentityToken,
    UserNameIdentityToken,
    X509IdentityToken
} from "node-opcua-types";
import should from "should";

import type { ServerSession } from "../source/server_session.js";
import {
    getTransferSessionIdentity,
    type ITransferSessionIdentity,
    sessionsCompatibleForTransfer
} from "../source/sessions_compatible_for_transfer.js";

// The destination argument is read for its user identity token, the client certificate of its
// channel (the transfer ApplicationUri is derived from that certificate) and the channel
// securityMode, so a minimal stand-in providing those is enough.
function fakeSession(
    userIdentityToken?: UserIdentityToken,
    options?: { certificate?: Certificate; claimedApplicationUri?: string; securityMode?: MessageSecurityMode }
): ServerSession {
    const { certificate, claimedApplicationUri, securityMode } = options ?? {};
    return {
        userIdentityToken,
        // caller-supplied, must NOT drive the transfer identity
        clientDescription: claimedApplicationUri !== undefined ? { applicationUri: claimedApplicationUri } : undefined,
        channel:
            securityMode !== undefined || certificate !== undefined
                ? { securityMode, clientCertificate: certificate ?? null }
                : undefined
    } as unknown as ServerSession;
}
// build a source identity snapshot the same way the server does (via getTransferSessionIdentity)
function identity(
    userIdentityToken?: UserIdentityToken,
    options?: { certificate?: Certificate; claimedApplicationUri?: string; securityMode?: MessageSecurityMode }
): ITransferSessionIdentity {
    return getTransferSessionIdentity(fakeSession(userIdentityToken, options));
}

async function makeCertificate(applicationUri: string): Promise<Certificate> {
    const rootFolder = fs.mkdtempSync(path.join(os.tmpdir(), "sct-cert-"));
    const cm = new OPCUACertificateManager({ rootFolder, automaticallyAcceptUnknownCertificate: true });
    await cm.initialize();
    await cm.createSelfSignedCertificate({
        applicationUri,
        subject: "/CN=sct",
        dns: ["localhost"],
        startDate: new Date(),
        validity: 30
    });
    const cert = readCertificate(path.join(rootFolder, "own", "certs", "self_signed_certificate.pem"));
    await cm.dispose();
    return cert;
}

// OPC UA Part 4 §5.13.7: a Subscription may only be transferred to a Session that operates on
// behalf of the same user as the Session that owns the Subscription.
describe("sessionsCompatibleForTransfer (OPC UA Part 4 §5.13.7)", () => {
    let certA: Certificate;
    let certB: Certificate;
    let certVictim: Certificate;
    let certAttacker: Certificate;
    before(async () => {
        certA = await makeCertificate("urn:app:client");
        certB = await makeCertificate("urn:app:other");
        certVictim = await makeCertificate("urn:app:victim");
        certAttacker = await makeCertificate("urn:app:attacker");
    });

    it("SCT-01 - refuses the transfer when the owning identity is unknown (fail closed)", () => {
        should(sessionsCompatibleForTransfer(undefined, fakeSession(new UserNameIdentityToken({ userName: "user1" })))).eql(false);
        should(sessionsCompatibleForTransfer(undefined, fakeSession(undefined))).eql(false);
    });

    it("SCT-02 - allows the transfer when neither session carries a user identity token", () => {
        should(sessionsCompatibleForTransfer(identity(undefined), fakeSession(undefined))).eql(true);
    });

    it("SCT-05 - allows username -> same username", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new UserNameIdentityToken({ userName: "user1" })),
                fakeSession(new UserNameIdentityToken({ userName: "user1" }))
            )
        ).eql(true);
    });

    it("SCT-06 - refuses username -> different username", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new UserNameIdentityToken({ userName: "user1" })),
                fakeSession(new UserNameIdentityToken({ userName: "user2" }))
            )
        ).eql(false);
    });

    it("SCT-07 - refuses username -> anonymous", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new UserNameIdentityToken({ userName: "user1" })),
                fakeSession(new AnonymousIdentityToken({}))
            )
        ).eql(false);
    });

    it("SCT-08 - allows x509 -> same certificate", () => {
        const certificateData = Buffer.from("aabbcc", "hex");
        should(
            sessionsCompatibleForTransfer(
                identity(new X509IdentityToken({ certificateData })),
                fakeSession(new X509IdentityToken({ certificateData: Buffer.from("aabbcc", "hex") }))
            )
        ).eql(true);
    });

    it("SCT-09 - refuses x509 -> different certificate", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new X509IdentityToken({ certificateData: Buffer.from("aabbcc", "hex") })),
                fakeSession(new X509IdentityToken({ certificateData: Buffer.from("ddeeff", "hex") }))
            )
        ).eql(false);
    });

    it("SCT-10 - refuses x509 -> username", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new X509IdentityToken({ certificateData: Buffer.from("aabbcc", "hex") })),
                fakeSession(new UserNameIdentityToken({ userName: "user1" }))
            )
        ).eql(false);
    });

    it("SCT-11 - getTransferSessionIdentity captures the session user identity token", () => {
        const userIdentityToken = new UserNameIdentityToken({ userName: "user1", password: Buffer.from("s3cret") });
        const snapshot = getTransferSessionIdentity(fakeSession(userIdentityToken));
        // the snapshot must keep the identity key but NOT the raw token / password
        snapshot.kind.should.eql("username");
        should(snapshot.userName).eql("user1");
        should(JSON.stringify(snapshot)).not.match(/s3cret/, "snapshot must not retain the password");

        // the snapshot must remain valid for a transfer decision even after the session is gone
        should(sessionsCompatibleForTransfer(snapshot, fakeSession(new UserNameIdentityToken({ userName: "user1" })))).eql(true);
        should(sessionsCompatibleForTransfer(snapshot, fakeSession(new UserNameIdentityToken({ userName: "user2" })))).eql(false);
    });

    // ---- anonymous user rule (§5.13.7): same ApplicationUri AND Sign/SignAndEncrypt channel ----

    it("SCT-12 - refuses anonymous -> username", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new AnonymousIdentityToken({}), { certificate: certA, securityMode: MessageSecurityMode.SignAndEncrypt }),
                fakeSession(new UserNameIdentityToken({ userName: "user1" }), {
                    certificate: certA,
                    securityMode: MessageSecurityMode.SignAndEncrypt
                })
            )
        ).eql(false);
    });

    it("SCT-13 - allows anonymous -> anonymous with the same channel certificate over a signed channel", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new AnonymousIdentityToken({}), { certificate: certA, securityMode: MessageSecurityMode.Sign }),
                fakeSession(new AnonymousIdentityToken({}), { certificate: certA, securityMode: MessageSecurityMode.Sign })
            )
        ).eql(true);
        should(
            sessionsCompatibleForTransfer(
                identity(new AnonymousIdentityToken({}), { certificate: certA, securityMode: MessageSecurityMode.SignAndEncrypt }),
                fakeSession(new AnonymousIdentityToken({}), {
                    certificate: certA,
                    securityMode: MessageSecurityMode.SignAndEncrypt
                })
            )
        ).eql(true);
    });

    it("SCT-14 - refuses anonymous -> anonymous with a different channel certificate (even over a signed channel)", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new AnonymousIdentityToken({}), {
                    certificate: certVictim,
                    securityMode: MessageSecurityMode.SignAndEncrypt
                }),
                fakeSession(new AnonymousIdentityToken({}), {
                    certificate: certAttacker,
                    securityMode: MessageSecurityMode.SignAndEncrypt
                })
            )
        ).eql(false);
    });

    it("SCT-14b - ignores the caller-supplied clientDescription.applicationUri (spoofed URI does not match)", () => {
        // the attacker session claims the victim URI in clientDescription but its channel
        // certificate is its own: the transfer must be refused
        should(
            sessionsCompatibleForTransfer(
                identity(new AnonymousIdentityToken({}), {
                    certificate: certVictim,
                    securityMode: MessageSecurityMode.SignAndEncrypt
                }),
                fakeSession(new AnonymousIdentityToken({}), {
                    certificate: certAttacker,
                    claimedApplicationUri: "urn:app:victim",
                    securityMode: MessageSecurityMode.SignAndEncrypt
                })
            )
        ).eql(false);
        // sanity: the same claimed URI with the victim certificate still matches
        should(
            sessionsCompatibleForTransfer(
                identity(new AnonymousIdentityToken({}), {
                    certificate: certVictim,
                    securityMode: MessageSecurityMode.SignAndEncrypt
                }),
                fakeSession(new AnonymousIdentityToken({}), {
                    certificate: certVictim,
                    claimedApplicationUri: "urn:app:victim",
                    securityMode: MessageSecurityMode.SignAndEncrypt
                })
            )
        ).eql(true);
    });

    it("SCT-15 - refuses anonymous -> anonymous when the channel has no certificate", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new AnonymousIdentityToken({}), { securityMode: MessageSecurityMode.SignAndEncrypt }),
                fakeSession(new AnonymousIdentityToken({}), { securityMode: MessageSecurityMode.SignAndEncrypt })
            )
        ).eql(false);
    });

    it("SCT-16 - refuses anonymous -> anonymous over an unsecured channel by default", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new AnonymousIdentityToken({}), { certificate: certA, securityMode: MessageSecurityMode.None }),
                fakeSession(new AnonymousIdentityToken({}), { certificate: certA, securityMode: MessageSecurityMode.None })
            )
        ).eql(false);
        // also refused if only one side is secured
        should(
            sessionsCompatibleForTransfer(
                identity(new AnonymousIdentityToken({}), { certificate: certA, securityMode: MessageSecurityMode.SignAndEncrypt }),
                fakeSession(new AnonymousIdentityToken({}), { certificate: certA, securityMode: MessageSecurityMode.None })
            )
        ).eql(false);
    });

    it("SCT-17 - allows anonymous over an unsecured channel only when explicitly relaxed", () => {
        should(
            sessionsCompatibleForTransfer(
                identity(new AnonymousIdentityToken({}), { certificate: certA, securityMode: MessageSecurityMode.None }),
                fakeSession(new AnonymousIdentityToken({}), { certificate: certB, securityMode: MessageSecurityMode.None }),
                { allowAnonymousTransferOnUnsecuredChannel: true }
            )
        ).eql(true);
    });

    // ---- fail closed, never throw (unsupported / asymmetric identity) ----

    it("SCT-18 - refuses (without throwing) when only one side carries a user identity token", () => {
        // authenticated owner, destination without a token
        should(() =>
            sessionsCompatibleForTransfer(identity(new UserNameIdentityToken({ userName: "user1" })), fakeSession(undefined))
        ).not.throw();
        should(
            sessionsCompatibleForTransfer(identity(new UserNameIdentityToken({ userName: "user1" })), fakeSession(undefined))
        ).eql(false);

        // owner without a token, authenticated destination
        should(() =>
            sessionsCompatibleForTransfer(identity(undefined), fakeSession(new UserNameIdentityToken({ userName: "user1" })))
        ).not.throw();
        should(
            sessionsCompatibleForTransfer(identity(undefined), fakeSession(new UserNameIdentityToken({ userName: "user1" })))
        ).eql(false);
    });

    it("SCT-19 - refuses (fail closed, without throwing) for an unsupported identity token type", () => {
        const issued = new IssuedIdentityToken({ tokenData: Buffer.from("opaque-token") });
        identity(issued).kind.should.eql("unsupported");
        should(() => sessionsCompatibleForTransfer(identity(issued), fakeSession(new IssuedIdentityToken({})))).not.throw();
        should(sessionsCompatibleForTransfer(identity(issued), fakeSession(new IssuedIdentityToken({})))).eql(false);
    });
});
