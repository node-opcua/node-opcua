import { AttributeIds, makePermissionFlag } from "node-opcua-data-model";
import { describeWithLeakDetector as describe } from "node-opcua-leak-detector";
import { type CallbackT, StatusCodes } from "node-opcua-status-code";
import type { CallMethodResultOptions } from "node-opcua-types";
import { DataType, type Variant } from "node-opcua-variant";
import should from "should";
import {
    type AddressSpace,
    type ISessionContext,
    type MethodCallInterceptor,
    makeRoles,
    type Namespace,
    PseudoSession,
    SessionContext,
    type UAMethod,
    type UAObject,
    type UAVariable,
    WellKnownRoles
} from "../dist/api/index.js";
import { getMiniAddressSpace, makeMockSessionContext } from "../testHelpers.js";

const context = SessionContext.defaultContext;

describe("UAMethod#execute error paths", () => {
    let addressSpace: AddressSpace;
    let namespace: Namespace;
    let counter = 0;

    before(async () => {
        addressSpace = await getMiniAddressSpace();
        namespace = addressSpace.getOwnNamespace();
    });
    after(() => {
        addressSpace.dispose();
    });

    function createMethod(): { obj: UAObject; method: UAMethod } {
        counter += 1;
        const obj = namespace.addObject({ browseName: `ExecObj${counter}`, organizedBy: addressSpace.rootFolder.objects });
        const method = namespace.addMethod(obj, {
            browseName: `ExecMethod${counter}`,
            inputArguments: [],
            outputArguments: [{ name: "result", dataType: DataType.UInt32 }]
        });
        return { obj, method };
    }
    function createBoundMethod(): { obj: UAObject; method: UAMethod } {
        const r = createMethod();
        r.method.bindMethod(async (_inputArguments: Variant[], _context: ISessionContext) => ({
            statusCode: StatusCodes.Good,
            outputArguments: [{ dataType: DataType.UInt32, value: 42 }]
        }));
        return r;
    }
    function executeWithCallback(
        method: UAMethod,
        obj: UAObject
    ): Promise<{ err: Error | null; result?: CallMethodResultOptions }> {
        return new Promise((resolve) => {
            method.execute(obj, [], context, (err, result) => resolve({ err, result }));
        });
    }
    async function callThroughService(obj: UAObject, method: UAMethod) {
        const session = new PseudoSession(addressSpace);
        return await session.call({ objectId: obj.nodeId, methodId: method.nodeId, inputArguments: [] });
    }

    it("readAttribute returns BadUserAccessDenied when the context cannot browse the method", () => {
        const { method } = createBoundMethod();
        method.setRolePermissions([{ roleId: WellKnownRoles.Operator, permissions: makePermissionFlag("Call") }]);
        const operator = makeMockSessionContext({ userName: "joe" });
        operator.getCurrentUserRoles = () => makeRoles([WellKnownRoles.Operator]);

        const dataValue = method.readAttribute(operator, AttributeIds.Executable);
        should(dataValue.statusCode).eql(StatusCodes.BadUserAccessDenied);
        should(dataValue.value.dataType).eql(DataType.Null);
    });

    it("execute returns BadNodeIdInvalid when called on a Variable", async () => {
        const { method } = createBoundMethod();
        const variable = namespace.addVariable({ browseName: `NotAnObject${counter}`, dataType: "Double" });
        const result = await method.execute(variable as unknown as UAObject, [], context);
        should(result.statusCode).eql(StatusCodes.BadNodeIdInvalid);
    });

    it("execute returns BadNotExecutable when the executable flag is false", async () => {
        const { obj, method } = createBoundMethod();
        method._getExecutableFlag = () => false;
        const result = await method.execute(obj, [], context);
        should(result.statusCode).eql(StatusCodes.BadNotExecutable);
    });

    describe("a method call interceptor that throws", () => {
        const interceptor: MethodCallInterceptor = () => {
            throw new Error("interceptor failure");
        };
        before(() => addressSpace.addMethodCallInterceptor(interceptor));
        after(() => addressSpace.removeMethodCallInterceptor(interceptor));

        it("execute passes the error and BadInternalError to the callback", async () => {
            const { obj, method } = createBoundMethod();
            const { err, result } = await executeWithCallback(method, obj);
            should(err?.message).eql("interceptor failure");
            should(result?.statusCode).eql(StatusCodes.BadInternalError);
            await should(method.execute(obj, [], context)).be.rejectedWith("interceptor failure");
        });

        it("the Call service returns BadInternalError", async () => {
            const { obj, method } = createBoundMethod();
            const result = await callThroughService(obj, method);
            should(result.statusCode).eql(StatusCodes.BadInternalError);
        });
    });

    describe("a bound method that reports an error to its callback", () => {
        function createFailingMethod() {
            const r = createMethod();
            r.method.bindMethod(
                (_inputArguments: Variant[], _context: ISessionContext, callback: CallbackT<CallMethodResultOptions>) => {
                    callback(new Error("method failure"));
                }
            );
            return r;
        }
        it("execute rejects", async () => {
            const { obj, method } = createFailingMethod();
            await should(method.execute(obj, [], context)).be.rejectedWith("method failure");
        });
        it("the Call service returns BadInternalError", async () => {
            const { obj, method } = createFailingMethod();
            const result = await callThroughService(obj, method);
            should(result.statusCode).eql(StatusCodes.BadInternalError);
        });
    });

    describe("a bound method that throws synchronously", () => {
        function createThrowingMethod() {
            const r = createMethod();
            r.method.bindMethod(
                (_inputArguments: Variant[], _context: ISessionContext, _callback: CallbackT<CallMethodResultOptions>) => {
                    throw new Error("sync failure");
                }
            );
            return r;
        }
        it("execute passes the error and BadInternalError to the callback", async () => {
            const { obj, method } = createThrowingMethod();
            const { err, result } = await executeWithCallback(method, obj);
            should(err?.message).eql("sync failure");
            should(result?.statusCode).eql(StatusCodes.BadInternalError);
        });
        it("the Call service returns BadInternalError", async () => {
            const { obj, method } = createThrowingMethod();
            const result = await callThroughService(obj, method);
            should(result.statusCode).eql(StatusCodes.BadInternalError);
        });
    });

    it("an afterCall listener that throws does not change the result", async () => {
        const { obj, method } = createBoundMethod();
        let listenerCalled = 0;
        method.on("afterCall", () => {
            listenerCalled += 1;
            throw new Error("listener failure");
        });
        const result = await method.execute(obj, [], context);
        should(listenerCalled).eql(1);
        should(result.statusCode).eql(StatusCodes.Good);
        should(result.outputArguments?.[0]?.value).eql(42);
    });

    it("getInputArguments returns [] when the InputArguments property has a null value", () => {
        counter += 1;
        const obj = namespace.addObject({ browseName: `ExecObj${counter}` });
        const method = namespace.addMethod(obj, {
            browseName: `ExecMethod${counter}`,
            inputArguments: [{ name: "a", dataType: DataType.UInt32 }],
            outputArguments: []
        });
        const inputArguments = method.getChildByName("InputArguments") as UAVariable;
        inputArguments.setValueFromSource({ dataType: DataType.ExtensionObject, value: null });
        should(inputArguments.readValue().value.value).eql(null);
        should(method.getInputArguments()).eql([]);
    });

    describe("a caller callback that throws", () => {
        // the callback form of execute: the caller's callback must be called once, even when it throws
        function callOnceAndThrow(method: UAMethod, obj: UAObject): Promise<number> {
            return new Promise((resolve) => {
                let calls = 0;
                method.execute(obj, [], context, () => {
                    calls += 1;
                    if (calls === 1) {
                        // leave time for a second call before reporting the count
                        setTimeout(() => resolve(calls), 50);
                        throw new Error("caller callback failure");
                    }
                });
            });
        }

        it("is called once when the method answers synchronously", async () => {
            const { obj, method } = createMethod();
            method.bindMethod(
                (_inputArguments: Variant[], _context: ISessionContext, callback: CallbackT<CallMethodResultOptions>) => {
                    callback(null, { statusCode: StatusCodes.Good, outputArguments: [{ dataType: DataType.UInt32, value: 1 }] });
                }
            );
            should(await callOnceAndThrow(method, obj)).eql(1);
        });

        it("is called once when an interceptor rejects the call", async () => {
            const { obj, method } = createBoundMethod();
            const interceptor: MethodCallInterceptor = () => StatusCodes.BadUserAccessDenied;
            addressSpace.addMethodCallInterceptor(interceptor);
            try {
                should(await callOnceAndThrow(method, obj)).eql(1);
            } finally {
                addressSpace.removeMethodCallInterceptor(interceptor);
            }
        });
    });
});
