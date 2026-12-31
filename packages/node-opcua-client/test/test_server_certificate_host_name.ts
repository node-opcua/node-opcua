import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import { readCertificate, readCertificateChain } from "node-opcua-crypto";
import { messageLogger } from "node-opcua-debug";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";

import { OPCUAClient, type ServerCertificateHostNameMismatch } from "../source/index.js";
import {
    checkServerCertificateHostName,
    compareHostName,
    compareHostWithNames,
    type HostNameVerdict
} from "../source/private/server_certificate_host_name.js";
import { testPath } from "./paths.js";

const ip = (hexadecimal: string) => hexadecimal.replace(/[^0-9a-f]/gi, "");
const names = {
    // plc1, plc1.plant.example, 192.168.1.5, 2001:db8::1, ::ffff:10.0.0.7
    full: {
        dns: ["plc1", "PLC1.plant.example", "dotted.example."],
        ips: [ip("c0 a8 01 05"), ip("20010db8 00000000 00000000 00000001"), ip("00000000 00000000 0000ffff 0a000007")]
    },
    addressAsName: { dns: ["192.168.1.5", "2001:db8::1"], ips: [] },
    notAnAddress: { dns: ["x]@[2001:db8::2"], ips: [] },
    wildcard: { dns: ["*.plant.example"], ips: [] },
    punycode: { dns: ["xn--mnchen-3ya.example"], ips: [] },
    local: { dns: ["plc1.local"], ips: [] },
    loopback: { dns: ["localhost"], ips: [ip("7f 00 00 01")] },
    none: { dns: [], ips: [] }
};

describe("server certificate and host name of the endpoint URL", function (this: Mocha.Suite) {
    this.timeout(60000);

    const cases: [keyof typeof names, string, HostNameVerdict][] = [
        ["full", "plc1", "match"],
        ["full", "PLC1", "match"],
        ["full", "plc1.", "match"],
        ["full", "plc1.plant.example", "match"],
        ["full", "dotted.example", "match"],
        ["full", "plc2", "mismatch"],
        ["full", "plc1.other.example", "mismatch"],
        ["full", "plc1.plant", "mismatch"],
        ["full", "192.168.1.5", "match"],
        ["full", "192.168.1.6", "mismatch"],
        ["full", "[2001:db8::1]", "match"],
        ["full", "[2001:DB8:0:0::1]", "match"],
        ["full", "[2001:db8::9]", "mismatch"],
        ["full", "10.0.0.7", "match"],
        ["full", "[::ffff:192.168.1.5]", "match"],
        ["addressAsName", "192.168.1.5", "match"],
        ["addressAsName", "192.168.1.50", "mismatch"],
        ["addressAsName", "[2001:db8:0::1]", "match"],
        ["notAnAddress", "[2001:db8::2]", "mismatch"],
        ["wildcard", "plc1.plant.example", "mismatch"],
        ["wildcard", "plant.example", "mismatch"],
        ["punycode", "münchen.example", "match"],
        // OPC 10000-4 5.6.2.1: a URL from a LDS-ME
        ["full", "plc1.local", "match"],
        ["full", "plc1.local.", "match"],
        ["full", "plc1.site.local", "mismatch"],
        ["full", ".local", "mismatch"],
        ["local", "plc1", "mismatch"],
        ["local", "plc1.local", "match"],
        ["none", "plc1", "mismatch"],
        ["none", "192.168.1.5", "mismatch"],
        ["none", "localhost", "loopback"],
        ["none", "localhost.", "loopback"],
        ["none", "plc.localhost", "loopback"],
        ["none", "127.0.0.1", "loopback"],
        ["none", "127.1.2.3", "loopback"],
        ["none", "[::1]", "loopback"],
        ["none", "[::ffff:127.0.0.1]", "loopback"],
        ["none", "localhost.example", "mismatch"],
        ["none", "127.0.0.1.example", "mismatch"],
        ["loopback", "localhost", "match"],
        ["loopback", "127.0.0.1", "match"]
    ];
    for (const [certificateNames, host, expected] of cases) {
        it(`SCH-1 ${host} with the names "${certificateNames}" is a ${expected}`, () => {
            const { dns, ips } = names[certificateNames];
            should(compareHostWithNames(`opc.tcp://${host}:4840/path`, dns, ips).verdict).eql(expected);
        });
    }

    it("SCH-2 a URL that cannot be read is not a match", () => {
        for (const url of ["not a url", "", "opc.tcp://"]) {
            should(compareHostWithNames(url, names.full.dns, names.full.ips).verdict).eql("unreadable", url);
        }
    });

    describe("with certificates", () => {
        let folder: string;
        let plc1: Buffer;
        let plc2: Buffer;

        before(async () => {
            folder = fs.mkdtempSync(path.join(os.tmpdir(), "host-name-"));
            const certificateManager = new OPCUACertificateManager({ rootFolder: path.join(folder, "pki") });
            await certificateManager.initialize();
            const make = async (name: string, dns: string[], ip: string[]) => {
                const outputFile = path.join(folder, `${name}.pem`);
                await certificateManager.createSelfSignedCertificate({
                    applicationUri: `urn:${name}`,
                    dns,
                    ip,
                    outputFile,
                    subject: `/CN=common-name-of-${name}`,
                    startDate: new Date(),
                    validity: 10
                });
                return readCertificateChain(outputFile)[0];
            };
            plc1 = await make("plc1", ["plc1", "plc1.plant.example"], ["192.168.1.5"]);
            plc2 = await make(
                "plc2",
                Array.from({ length: 30 }, (_, i) => `plc2-${i}`),
                []
            );
            certificateManager.dispose();
        });
        after(() => {
            fs.rmSync(folder, { recursive: true, force: true });
        });

        it("SCH-3 reads the DNS names and the IP addresses, and not the common name", () => {
            should(compareHostName("opc.tcp://plc1.plant.example:4840", plc1)).eql({
                verdict: "match",
                host: "plc1.plant.example",
                names: ["plc1", "plc1.plant.example", "192.168.1.5"]
            });
            should(compareHostName("opc.tcp://192.168.1.5:4840", plc1).verdict).eql("match");
            should(compareHostName("opc.tcp://common-name-of-plc1:4840", plc1).verdict).eql("mismatch");
        });

        it("SCH-4 reads only the first certificate of a chain", () => {
            should(compareHostName("opc.tcp://plc1:4840", Buffer.concat([plc1, plc2])).verdict).eql("match");
            should(compareHostName("opc.tcp://plc1:4840", Buffer.concat([plc2, plc1])).verdict).eql("mismatch");
            should(checkServerCertificateHostName("refuse", "opc.tcp://plc1:4840", [plc1, plc2])).eql(null);
            should(checkServerCertificateHostName("refuse", "opc.tcp://plc1:4840", [plc2, plc1])).not.eql(null);
        });

        it("SCH-5 a certificate that cannot be read is not a match", () => {
            const junk = Buffer.from("this is not a certificate");
            should(compareHostName("opc.tcp://plc1:4840", junk).verdict).eql("unreadable");
            const err = checkServerCertificateHostName("refuse", "opc.tcp://plc1:4840", junk);
            should(err?.statusCode).eql(StatusCodes.BadCertificateHostNameInvalid);

            const warnings = warningsOf(() => {
                should(checkServerCertificateHostName("warn", "opc.tcp://sch5:4840", junk)).eql(null);
            });
            should(warnings.length).eql(1);
            should(warnings[0]).match(/cannot compare/);
            should(warnings[0]).not.match(/use one of these names|alternateHostname|The client connects/);
        });

        function warningsOf(action: () => void): string[] {
            const warnings: string[] = [];
            const listener = (...args: unknown[]) => {
                warnings.push(String(args[0]));
            };
            messageLogger.on("warningMessage", listener);
            try {
                action();
            } finally {
                messageLogger.removeListener("warningMessage", listener);
            }
            return warnings.filter((message) => message.includes("NODE-OPCUA-W44"));
        }

        it("SCH-6 warn: one warning for each host and certificate, and no error", () => {
            const compare = (url: string, certificate: Buffer) =>
                should(checkServerCertificateHostName("warn", url, certificate)).eql(null);

            const first = warningsOf(() => compare("opc.tcp://sch6:4840", plc1));
            should(first.length).eql(1);
            should(first[0]).containEql('"sch6"');
            should(first[0]).containEql('"plc1", "plc1.plant.example", "192.168.1.5"');

            should(warningsOf(() => compare("opc.tcp://sch6:4841/other", plc1)).length).eql(0);
            should(warningsOf(() => compare("opc.tcp://sch6-other:4840", plc1)).length).eql(1);
            const second = warningsOf(() => compare("opc.tcp://sch6:4840", plc2));
            should(second.length).eql(1);
            should(second[0]).containEql('"plc2-9" and 20 more');
            should(warningsOf(() => compare("opc.tcp://plc1:4840", plc1)).length).eql(0);
            should(warningsOf(() => compare("opc.tcp://localhost:4840", plc1)).length).eql(0);
        });

        it("SCH-7 refuse: an error each time; ignore: no error and no warning", () => {
            const warnings = warningsOf(() => {
                for (let i = 0; i < 2; i++) {
                    const err = checkServerCertificateHostName("refuse", "opc.tcp://sch7:4840", plc1);
                    should(err?.statusCode).eql(StatusCodes.BadCertificateHostNameInvalid);
                    should(err?.message).match(/^BadCertificateHostNameInvalid: .*"sch7".*"plc1"/);
                }
                should(checkServerCertificateHostName("refuse", "opc.tcp://127.0.0.1:4840", plc1)).eql(null);
                should(checkServerCertificateHostName("ignore", "opc.tcp://sch7:4840", plc1)).eql(null);
            });
            should(warnings).eql([]);
        });

        it("SCH-8 nothing is compared without a requested URL or without a certificate", () => {
            should(checkServerCertificateHostName("refuse", undefined, plc1)).eql(null);
            should(checkServerCertificateHostName("refuse", "opc.tcp://sch8:4840", undefined)).eql(null);
            should(checkServerCertificateHostName("refuse", "opc.tcp://sch8:4840", Buffer.alloc(0))).eql(null);
        });
    });

    describe("option serverCertificateHostNameMismatch", () => {
        const option = (client: OPCUAClient) =>
            (client as unknown as { serverCertificateHostNameMismatch: string }).serverCertificateHostNameMismatch;

        it('SCH-9 the default is "warn"', async () => {
            for (const value of [undefined, "warn", "refuse", "ignore"] as const) {
                const client = OPCUAClient.create({ serverCertificateHostNameMismatch: value });
                should(option(client)).eql(value ?? "warn");
                await client.disconnect();
            }
        });

        it("SCH-10 another value throws, and the certificate manager is not kept", () => {
            const clientCertificateManager = {
                referenceCounter: 0,
                rootDir: testPath("fixtures"),
                privateKey: testPath("fixtures", "private_key.pem")
            };
            for (const value of ["Refuse", "", null, true]) {
                should(() =>
                    OPCUAClient.create({
                        clientCertificateManager: clientCertificateManager as never,
                        serverCertificateHostNameMismatch: value as unknown as ServerCertificateHostNameMismatch
                    })
                ).throw(/serverCertificateHostNameMismatch.*"warn", "refuse", "ignore"/);
            }
            should(clientCertificateManager.referenceCounter).eql(0);
        });
    });

    describe("with requireTrustedServerForUserName", () => {
        // the certificate of CreateSession, on a channel without security
        type Internals = {
            _requestedEndpointUrl?: string;
            createUserIdentityToken(context: unknown, identity: unknown, callback: (err: Error | null) => void): void;
        };
        const serverCertificate = readCertificate(testPath("fixtures", "user1_certificate.pem"));

        async function tokenError(options: {
            requireTrustedServerForUserName: boolean;
            serverCertificateHostNameMismatch: ServerCertificateHostNameMismatch;
        }): Promise<(Error & { statusCode?: unknown }) | null> {
            const { SecurityPolicy } = await import("node-opcua-secure-channel");
            const { EndpointDescription, MessageSecurityMode, UserTokenType } = await import("node-opcua-types");
            const client = OPCUAClient.create({
                ...options,
                clientCertificateManager: {
                    rootDir: testPath("fixtures"),
                    privateKey: testPath("fixtures", "private_key.pem"),
                    checkCertificate: async () => StatusCodes.Good
                } as never
            });
            const internals = client as unknown as Internals;
            internals._requestedEndpointUrl = "opc.tcp://sch11:4840";
            const context = {
                endpoint: new EndpointDescription({
                    endpointUrl: "opc.tcp://sch11:4840",
                    securityMode: MessageSecurityMode.None,
                    securityPolicyUri: SecurityPolicy.None,
                    userIdentityTokens: [
                        {
                            policyId: "username",
                            tokenType: UserTokenType.UserName,
                            securityPolicyUri: SecurityPolicy.Basic256Sha256
                        }
                    ]
                }),
                securityPolicy: SecurityPolicy.None,
                serverCertificate,
                serverNonce: Buffer.alloc(32, 1)
            };
            const err = await new Promise<Error | null>((resolve) =>
                internals.createUserIdentityToken(
                    context,
                    { type: UserTokenType.UserName, userName: "user1", password: "password1" },
                    resolve
                )
            );
            await client.disconnect();
            return err;
        }

        it("SCH-11 the certificate of CreateSession is also compared", async () => {
            const err = await tokenError({
                requireTrustedServerForUserName: true,
                serverCertificateHostNameMismatch: "refuse"
            });
            should(err?.statusCode).eql(StatusCodes.BadCertificateHostNameInvalid);
        });

        it("SCH-12 the token is made with the default, or without requireTrustedServerForUserName", async () => {
            should(
                await tokenError({ requireTrustedServerForUserName: true, serverCertificateHostNameMismatch: "warn" })
            ).not.be.an.Error();
            should(
                await tokenError({ requireTrustedServerForUserName: false, serverCertificateHostNameMismatch: "refuse" })
            ).not.be.an.Error();
        });
    });
});
