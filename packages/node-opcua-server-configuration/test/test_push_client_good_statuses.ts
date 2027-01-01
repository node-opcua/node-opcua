import { DataValue } from "node-opcua-data-value";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { ExpandedNodeId, NodeId, resolveNodeId } from "node-opcua-nodeid";
import type { IBasicSessionAsync } from "node-opcua-pseudo-session";
import { BrowsePathResult } from "node-opcua-service-translate-browse-path";
import { StatusCode, StatusCodes } from "node-opcua-status-code";
import { CallMethodResult } from "node-opcua-types";
import { DataType, VariantArrayType, type VariantOptions } from "node-opcua-variant";
import should from "should";
import { CertificateGroup, ClientPushCertificateManagement, TrustListClient } from "../dist/index.js";
import { TrustListMasks } from "../dist/server/trust_list_server.js";

const group = "DefaultApplicationGroup";
const certificateType = ClientPushCertificateManagement.rsaSha256ApplicationCertificateType;
const handle: VariantOptions = { dataType: DataType.UInt32, value: 42 };
const yes: VariantOptions = { dataType: DataType.Boolean, value: true };
const certificates: VariantOptions = {
    arrayType: VariantArrayType.Array,
    dataType: DataType.ByteString,
    value: [Buffer.from("certificate")]
};
const types: VariantOptions = { arrayType: VariantArrayType.Array, dataType: DataType.NodeId, value: [certificateType] };

/** a server that answers each Call and each Read with the same status and the same values */
function makeSession(statusCode: StatusCode, outputArguments: VariantOptions[] = [], options: { browse?: StatusCode } = {}) {
    const answer = { outputArguments, statusCode };
    const session = {
        call: async () => new CallMethodResult(answer),
        read: async () => new DataValue({ statusCode: answer.statusCode, value: answer.outputArguments[0] }),
        translateBrowsePath: async (paths: unknown) => {
            const found = () =>
                new BrowsePathResult({
                    statusCode: options.browse ?? StatusCodes.Good,
                    targets: [{ targetId: ExpandedNodeId.fromNodeId(resolveNodeId("i=1")) }]
                });
            return Array.isArray(paths) ? paths.map(found) : found();
        }
    } as unknown as IBasicSessionAsync;
    return { answer, session };
}
const makeClient = (statusCode: StatusCode, outputArguments?: VariantOptions[]) =>
    new ClientPushCertificateManagement(makeSession(statusCode, outputArguments).session);
const makeTrustList = (statusCode: StatusCode, outputArguments?: VariantOptions[]) => {
    const { answer, session } = makeSession(statusCode, outputArguments);
    return { answer, trustList: new TrustListClient(session, resolveNodeId("i=2")) };
};
const updateCertificate = (client: ClientPushCertificateManagement) =>
    client.updateCertificate(group, certificateType, Buffer.from("certificate"), []);

describe("Push certificate client: the status codes that a server can answer", () => {
    for (const statusCode of [
        StatusCodes.Good,
        StatusCodes.GoodNonCriticalTimeout,
        StatusCodes.GoodCompletesAsynchronously,
        StatusCodes.GoodWithOverflowBit
    ]) {
        describe(`${statusCode.toString()} is a success`, () => {
            it("openWithMasks keeps the handle, and closeAndUpdate gives applyChangesRequired", async () => {
                const { answer, trustList } = makeTrustList(statusCode, [handle]);
                should(await trustList.openWithMasks(TrustListMasks.All)).eql(42);
                should(trustList.fileHandle).eql(42);

                answer.outputArguments = [yes];
                should(await trustList.closeAndUpdate()).eql(true);
                should(trustList.fileHandle).eql(0);
            });
            it("updateCertificate gives applyChangesRequired", async () => {
                const result = await updateCertificate(makeClient(statusCode, [yes]));
                should(result.applyChangesRequired).eql(true);
                should(result.statusCode.value).eql(statusCode.value);
            });
            it("createSigningRequest gives the request", async () => {
                const request: VariantOptions = { dataType: DataType.ByteString, value: Buffer.from("request") };
                const result = await makeClient(statusCode, [request]).createSigningRequest(group, certificateType, null);
                should(result.certificateSigningRequest?.toString()).eql("request");
                should(result.statusCode.value).eql(statusCode.value);
            });
            it("getRejectedList and getCertificates give the certificates", async () => {
                const rejected = await makeClient(statusCode, [certificates]).getRejectedList();
                should(rejected.certificates?.map(String)).eql(["certificate"]);
                should(rejected.statusCode.value).eql(statusCode.value);

                const current = await makeClient(statusCode, [types, certificates]).getCertificates(group);
                should(current.certificates?.map(String)).eql(["certificate"]);
                should(current.statusCode.value).eql(statusCode.value);
                should(current.certificateTypeIds?.map(String)).eql([certificateType.toString()]);
            });
            it("the objects of a certificate group are found", async () => {
                const { session } = makeSession(statusCode, [types], { browse: statusCode });
                const certificateGroup = new CertificateGroup(session, resolveNodeId("i=3"));
                should((await certificateGroup.getCertificateTypes()).map(String)).eql([certificateType.toString()]);
                should(await certificateGroup.getTrustList()).be.instanceOf(TrustListClient);

                const withCertificates = makeSession(StatusCodes.Good, [types, certificates], { browse: statusCode });
                const result = await new ClientPushCertificateManagement(withCertificates.session).getCertificates(group);
                should(result.certificates?.length).eql(1);
            });
        });
    }

    // GoodCallAgain is Good, but it says that the operation is not finished
    for (const statusCode of [
        StatusCodes.GoodCallAgain,
        StatusCode.makeStatusCode(StatusCodes.GoodCallAgain, "Overflow | InfoTypeDataValue"),
        StatusCodes.Uncertain,
        StatusCodes.BadUserAccessDenied
    ]) {
        it(`${statusCode.toString()} is not a success`, async () => {
            const refused = { message: new RegExp(statusCode.name.replace(/#.*/, "")) };
            const { answer, trustList } = makeTrustList(statusCode, [handle]);
            await should(trustList.openWithMasks(TrustListMasks.All)).be.rejectedWith(refused);
            should(trustList.fileHandle).eql(0);

            answer.statusCode = StatusCodes.Good;
            await trustList.openWithMasks(TrustListMasks.All);
            answer.statusCode = statusCode;
            answer.outputArguments = [yes];
            await should(trustList.closeAndUpdate()).be.rejectedWith(refused);
            // CloseAndUpdate closes the file in each case
            should(trustList.fileHandle).eql(0);

            const updated = await updateCertificate(makeClient(statusCode, [yes]));
            should(updated.applyChangesRequired).eql(false);
            should(updated.statusCode.value).eql(statusCode.value);

            const request: VariantOptions = { dataType: DataType.ByteString, value: Buffer.from("request") };
            const signing = await makeClient(statusCode, [request]).createSigningRequest(group, certificateType, null);
            should(signing.certificateSigningRequest).eql(undefined);
            should(signing.statusCode.value).eql(statusCode.value);

            const rejected = await makeClient(statusCode, [certificates]).getRejectedList();
            should(rejected.certificates).eql(undefined);
            should(rejected.statusCode.value).eql(statusCode.value);

            const current = await makeClient(statusCode, [types, certificates]).getCertificates(group);
            should(current.certificates).eql(undefined);
            should(current.statusCode.value).eql(statusCode.value);
        });
    }

    for (const statusCode of [StatusCodes.Uncertain, StatusCodes.BadUserAccessDenied]) {
        it(`${statusCode.name}: the error of a refused read of CertificateTypes names the status of the read`, async () => {
            const { session } = makeSession(statusCode, [types]);
            await should(new CertificateGroup(session, resolveNodeId("i=3")).getCertificateTypes()).be.rejectedWith({
                message: new RegExp(statusCode.name)
            });
        });
    }

    it("a refused browse path is not a success", async () => {
        const { session } = makeSession(StatusCodes.Good, [types, certificates], { browse: StatusCodes.Uncertain });
        const certificateGroup = new CertificateGroup(session, NodeId.nullNodeId);
        await should(certificateGroup.getCertificateTypes()).be.rejectedWith(/Uncertain/);
        await should(certificateGroup.getTrustList()).be.rejectedWith(/Uncertain/);
        const result = await new ClientPushCertificateManagement(session).getCertificates(group);
        should(result.statusCode).eql(StatusCodes.BadMethodInvalid);
    });

    describe("a Good status without the result of the Method", () => {
        it("GoodNoData for a list: the status is given as it is, without certificates", async () => {
            const empty: VariantOptions = { dataType: DataType.Null };
            for (const outputArguments of [[], [empty, empty]]) {
                const client = makeClient(StatusCodes.GoodNoData, outputArguments);
                should(await client.getRejectedList()).eql({ statusCode: StatusCodes.GoodNoData });
                should(await client.getCertificates(group)).eql({ statusCode: StatusCodes.GoodNoData });
            }
            const { session } = makeSession(StatusCodes.GoodNoData);
            should(await new CertificateGroup(session, resolveNodeId("i=3")).getCertificateTypes()).eql([]);
        });
        it("a list of another type, or a plain Good without a list, is an error", async () => {
            for (const client of [makeClient(StatusCodes.Good), makeClient(StatusCodes.GoodNonCriticalTimeout, [yes, yes])]) {
                should(await client.getRejectedList()).eql({ statusCode: StatusCodes.BadInvalidArgument });
                should(await client.getCertificates(group)).eql({ statusCode: StatusCodes.BadInvalidArgument });
            }
        });
        for (const statusCode of [StatusCodes.Good, StatusCodes.GoodNoData]) {
            it(`${statusCode.name}: createSigningRequest without a request is an error`, async () => {
                for (const outputArguments of [[], [yes], [{ dataType: DataType.Null }]]) {
                    const client = makeClient(statusCode, outputArguments);
                    const result = await client.createSigningRequest(group, certificateType, null);
                    should(result).eql({ statusCode: StatusCodes.BadInternalError });
                }
            });
            it(`${statusCode.name}: applyChangesRequired is never a guess`, async () => {
                for (const outputArguments of [[], [handle], [{ dataType: DataType.Null }]]) {
                    const result = await updateCertificate(makeClient(statusCode, outputArguments));
                    should(result).eql({ applyChangesRequired: false, statusCode: StatusCodes.BadInternalError });
                }

                const { answer, trustList } = makeTrustList(StatusCodes.Good, [handle]);
                await trustList.openWithMasks(TrustListMasks.All);
                answer.statusCode = statusCode;
                answer.outputArguments = [];
                await should(trustList.closeAndUpdate()).be.rejectedWith(/applyChangesRequired/);
                should(trustList.fileHandle).eql(0);
            });
            it(`${statusCode.name}: openWithMasks without a handle fails`, async () => {
                const { trustList } = makeTrustList(statusCode);
                await should(trustList.openWithMasks(TrustListMasks.All)).be.rejectedWith(/file handle/);
                should(trustList.fileHandle).eql(0);
            });
        }
    });
});
