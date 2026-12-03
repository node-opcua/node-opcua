import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { findMethodId } from "node-opcua-pseudo-session";
import type { BrowsePath, BrowsePathResult } from "node-opcua-service-translate-browse-path";
import { StatusCodes } from "node-opcua-status-code";
import should from "should";
import {
    type AddressSpace,
    type Namespace,
    PseudoSession,
    type UAMethod,
    type UAObject,
    type UAObjectType
} from "../dist/api/index.js";
import { getMiniAddressSpace } from "../testHelpers.js";

describe("findMethodId", () => {
    let addressSpace: AddressSpace;
    let namespace: Namespace;
    let session: PseudoSession;

    let baseType: UAObjectType;
    let derivedType: UAObjectType;
    let baseMethod: UAMethod;
    let typeMethod: UAMethod;
    let objectWithMethod: UAObject;
    let directMethod: UAMethod;
    let objectOfBaseType: UAObject;
    let objectOfDerivedType: UAObject;

    before(async () => {
        addressSpace = await getMiniAddressSpace();
        namespace = addressSpace.getOwnNamespace();

        baseType = namespace.addObjectType({ browseName: "MyBaseObjectType" });
        baseMethod = namespace.addMethod(baseType, {
            browseName: "BaseMethod",
            inputArguments: [],
            outputArguments: []
        });
        typeMethod = namespace.addMethod(baseType, {
            browseName: "TypeMethod",
            inputArguments: [],
            outputArguments: []
        });
        derivedType = namespace.addObjectType({ browseName: "MyDerivedObjectType", subtypeOf: baseType });

        objectWithMethod = namespace.addObject({ browseName: "ObjectWithMethod", organizedBy: addressSpace.rootFolder.objects });
        directMethod = namespace.addMethod(objectWithMethod, {
            browseName: "DirectMethod",
            inputArguments: [],
            outputArguments: []
        });

        // addObject with a typeDefinition does not instantiate the methods of the type
        objectOfBaseType = namespace.addObject({
            browseName: "ObjectOfBaseType",
            typeDefinition: baseType,
            organizedBy: addressSpace.rootFolder.objects
        });
        objectOfDerivedType = namespace.addObject({
            browseName: "ObjectOfDerivedType",
            typeDefinition: derivedType,
            organizedBy: addressSpace.rootFolder.objects
        });

        session = new PseudoSession(addressSpace);
    });
    after(() => {
        addressSpace.dispose();
    });

    it("should find a method that is a direct child of the object", async () => {
        const result = await findMethodId(session, objectWithMethod.nodeId, "1:DirectMethod");
        should(result.methodId?.toString()).eql(directMethod.nodeId.toString());
    });

    it("should find a method on the type definition when the object does not have it", async () => {
        should(objectOfBaseType.getMethodByName("TypeMethod")).eql(null);
        const result = await findMethodId(session, objectOfBaseType.nodeId, "1:TypeMethod");
        should(result.methodId?.toString()).eql(typeMethod.nodeId.toString());
    });

    it("should find a method defined only on a supertype of the type definition", async () => {
        should(derivedType.getMethodByName("BaseMethod")).eql(null);
        const result = await findMethodId(session, objectOfDerivedType.nodeId, "1:BaseMethod");
        should(result.methodId?.toString()).eql(baseMethod.nodeId.toString());
    });

    it("should return an error when the method is found nowhere in the type hierarchy", async () => {
        const result = await findMethodId(session, objectOfDerivedType.nodeId, "1:NoSuchMethod");
        should(result.methodId).eql(null);
        const err = (result as { err: Error }).err;
        should(err).be.instanceOf(Error);
        should(err.message).eql("cannot find typeDefinition");
    });

    it("should return an error when the node has no type definition", async () => {
        // an ObjectType has no HasTypeDefinition reference
        const result = await findMethodId(session, derivedType.nodeId, "1:NoSuchMethod");
        should(result.methodId).eql(null);
        should((result as { err: Error }).err.message).eql("cannot find typeDefinition");
    });

    it("should return an error when translateBrowsePath is Good but has no target", async () => {
        // the address space never answers Good without a target: a session wrapper produces it
        class NoTargetSession extends PseudoSession {
            public override translateBrowsePath(browsePath: BrowsePath): Promise<BrowsePathResult>;
            public override translateBrowsePath(browsePaths: BrowsePath[]): Promise<BrowsePathResult[]>;
            public override translateBrowsePath(..._args: unknown[]): Promise<BrowsePathResult | BrowsePathResult[]> {
                const result = { statusCode: StatusCodes.Good, targets: null } as unknown as BrowsePathResult;
                return Promise.resolve(result);
            }
        }
        const noTargetSession = new NoTargetSession(addressSpace);
        const result = await findMethodId(noTargetSession, objectWithMethod.nodeId, "1:DirectMethod");
        should(result.methodId).eql(null);
        should((result as { err: Error }).err.message).match(/cannot find 1:DirectMethod Method/);
    });
});
