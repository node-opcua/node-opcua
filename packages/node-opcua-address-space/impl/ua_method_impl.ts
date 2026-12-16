/**
 * @module node-opcua-address-space
 */

import { callbackify } from "node:util";
import {
    type CloneExtraInfo,
    type CloneFilter,
    type CloneOptions,
    defaultCloneFilter,
    type ISessionContext,
    type MethodFunctor,
    type MethodFunctorA,
    type MethodFunctorC,
    makeDefaultCloneExtraInfo,
    type UAMethod,
    type UAMethodEvents,
    type UAObject,
    type UAObjectType,
    type UAVariable
} from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import { AttributeIds, type DiagnosticInfo, NodeClass, type QualifiedNameLike } from "node-opcua-data-model";
import { DataValue, type DataValueLike } from "node-opcua-data-value";
import { checkDebugFlag, make_debugLog, make_errorLog, make_warningLog } from "node-opcua-debug";
import type { NodeId } from "node-opcua-nodeid";
import type { NumericRange } from "node-opcua-numeric-range";
import { Argument } from "node-opcua-service-call";
import { type CallbackT, type StatusCode, StatusCodes } from "node-opcua-status-code";
import { type CallMethodResultOptions, PermissionType } from "node-opcua-types";
import { DataType, Variant, type VariantLike } from "node-opcua-variant";
import type { SessionContext } from "../api/session_context.js";
import type { AddressSpacePrivate } from "./address_space_private.js";
import { BaseNodeImpl, type InternalBaseNodeOptions } from "./base_node_impl.js";
import { _clone } from "./base_node_private.js";
import { _handle_hierarchy_parent } from "./handle_hierarchy_parent.js";

const warningLog = make_warningLog("ua_method_impl");
const debugLog = make_debugLog("ua_method_impl");
const doDebug = checkDebugFlag("ua_method_impl");
const errorLog = make_errorLog("ua_method_impl");

function default_check_valid_argument(arg: unknown): boolean {
    return (arg as object) instanceof Argument;
}

export interface IMethodOptons extends InternalBaseNodeOptions {
    methodDeclarationId: NodeId;
}
export class UAMethodImpl extends BaseNodeImpl<UAMethodEvents> implements UAMethod {
    public static checkValidArgument(args: unknown): boolean {
        return default_check_valid_argument(args);
    }

    public readonly nodeClass = NodeClass.Method;

    public get typeDefinitionObj(): UAObjectType {
        return super.typeDefinitionObj as UAObjectType;
    }

    public get parent(): UAObject | null {
        return super.parent as UAObject;
    }

    public methodDeclarationId: NodeId;
    public _getExecutableFlag?: (this: UAMethod, context: ISessionContext | null) => boolean;

    // always the callback form: bindMethod normalises the promise form before storing it. A union
    // here would be wider than what can be held, and `.call` on a union of signatures does not
    // resolve to the callback one.
    public _asyncExecutionFunction?: MethodFunctorC;

    constructor(options: IMethodOptons) {
        super(options);
        this.methodDeclarationId = options.methodDeclarationId;
    }

    /**
     *
     *
     */
    public getExecutableFlag(context: ISessionContext | null): boolean {
        if (!this.isBound()) {
            return false;
        }
        if (this._getExecutableFlag) {
            return this._getExecutableFlag(context);
        }
        return true;
    }
    public getUserExecutableFlag(context: ISessionContext | null): boolean {
        if (context && !context.checkPermission(this, PermissionType.Call)) {
            return false;
        }
        if (!this.getExecutableFlag(context)) return false;
        return true;
    }
    /**
     *
     * @returns  true if the method is bound
     */
    public isBound(): boolean {
        return typeof this._asyncExecutionFunction === "function";
    }

    public readAttribute(
        context: ISessionContext | null,
        attributeId: AttributeIds,
        indexRange?: NumericRange,
        dataEncoding?: QualifiedNameLike | null
    ): DataValue {
        const deniedByBrowse = this._readDeniedByBrowse(context, attributeId);
        if (deniedByBrowse) {
            return deniedByBrowse;
        }

        const options: DataValueLike = {};
        switch (attributeId) {
            case AttributeIds.Executable:
                options.value = { dataType: DataType.Boolean, value: this.getExecutableFlag(context) };
                options.statusCode = StatusCodes.Good;
                break;
            case AttributeIds.UserExecutable:
                options.value = { dataType: DataType.Boolean, value: this.getUserExecutableFlag(context) };
                options.statusCode = StatusCodes.Good;
                break;
            default:
                return BaseNodeImpl.prototype.readAttribute.call(this, context, attributeId, indexRange, dataEncoding);
        }
        return new DataValue(options);
    }

    public getInputArguments(): Argument[] {
        return this._getArguments("InputArguments");
    }

    public getOutputArguments(): Argument[] {
        return this._getArguments("OutputArguments");
    }

    public bindMethod(async_func: MethodFunctor): void {
        assert(typeof async_func === "function");
        const callbackForm: MethodFunctorC =
            async_func.length === 2
                ? (callbackify(async_func as MethodFunctorA) as MethodFunctorC)
                : (async_func as MethodFunctorC);
        assert(callbackForm.length === 3, ` a method with callback should have 3 arguments : got ${callbackForm.length}`);
        this._asyncExecutionFunction = callbackForm;
    }
    public execute(
        object: UAObject | UAObjectType | null,
        inputArguments: null | VariantLike[],
        context: SessionContext
    ): Promise<CallMethodResultOptions>;
    public execute(
        object: UAObject | UAObjectType | null,
        inputArguments: null | VariantLike[],
        context: ISessionContext,
        callback: CallbackT<CallMethodResultOptions>
    ): void;
    public execute(
        object: UAObject | UAObjectType | null,
        inputArguments: VariantLike[] | null,
        context: ISessionContext,
        callback?: CallbackT<CallMethodResultOptions>
    ): Promise<CallMethodResultOptions> | undefined {
        /* c8 ignore start */
        if (!callback) {
            throw new Error("execute need to be promisified");
        }
        /* c8 ignore stop */
        assert(inputArguments === null || Array.isArray(inputArguments));
        inputArguments = (inputArguments || []).map(Variant.coerce);
        assert(inputArguments.length === 0 || inputArguments[0] instanceof Variant);
        assert(context !== null && typeof context === "object");
        assert(typeof callback === "function");

        // the callback is called once: a callback that throws must not be called again with BadInternalError
        const userCallback = callback;
        let callbackCalled = false;
        callback = (err: Error | null, result?: CallMethodResultOptions) => {
            if (callbackCalled) {
                return;
            }
            callbackCalled = true;
            userCallback(err, result);
        };

        object = object || (this.parent as UAObject);
        const callObject = this._executeCheckPreconditions(object, context, callback);
        if (!callObject) {
            return;
        }
        context.object = callObject;

        const coercedInputArguments = inputArguments as Variant[];
        this._executeInterceptorsThenCall(context, callObject, coercedInputArguments, callback).catch((err) => {
            if (err instanceof Error) {
                warningLog("ERR in method interceptor", err.message);
            }
            callback?.(err as Error, { statusCode: StatusCodes.BadInternalError });
        });
        return undefined;
    }

    /** the guards a method call must pass before the interceptors run; answers the callback and returns null when one fails */
    private _executeCheckPreconditions(
        object: UAObject | UAObjectType | null,
        context: ISessionContext,
        callback: CallbackT<CallMethodResultOptions>
    ): UAObject | UAObjectType | null {
        /* c8 ignore start */
        if (!object) {
            errorLog("UAMethod#execute expects a valid object");
            callback(null, { statusCode: StatusCodes.BadInternalError });
            return null;
        }
        /* c8 ignore stop */

        // a NodeClass, not narrowed by the type of object: execute may be given any node
        const objectNodeClass: NodeClass = object.nodeClass;
        if (objectNodeClass !== NodeClass.Object && objectNodeClass !== NodeClass.ObjectType) {
            warningLog(
                "Method " +
                    this.nodeId.toString() +
                    " " +
                    this.browseName.toString() +
                    " called for a node that is not a Object/ObjectType but " +
                    NodeClass[objectNodeClass]
            );
            callback(null, { statusCode: StatusCodes.BadNodeIdInvalid });
            return null;
        }
        if (!this._asyncExecutionFunction) {
            warningLog(`Method ${this.nodeId.toString()} ${this.browseName.toString()} has not been bound`);
            callback(null, { statusCode: StatusCodes.BadInternalError });
            return null;
        }
        if (!this.getExecutableFlag(context)) {
            warningLog(`Method ${this.nodeId.toString()} ${this.browseName.toString()} is not executable`);
            callback(null, { statusCode: StatusCodes.BadNotExecutable });
            return null;
        }
        if (context.isAccessRestricted(this)) {
            callback(null, { statusCode: StatusCodes.BadSecurityModeInsufficient });
            return null;
        }
        if (!context.checkPermission(this, PermissionType.Call)) {
            callback(null, { statusCode: StatusCodes.BadUserAccessDenied });
            return null;
        }
        return object;
    }

    /** runs the method call interceptors sequentially; only when all answer Good does it call the bound method */
    private async _executeInterceptorsThenCall(
        context: ISessionContext,
        callObject: UAObject | UAObjectType,
        coercedInputArguments: Variant[],
        callback: CallbackT<CallMethodResultOptions>
    ): Promise<void> {
        const inputArgumentDiagnosticInfos: DiagnosticInfo[] = [];
        const addressSpace = this.addressSpace as AddressSpacePrivate;
        const interceptors = addressSpace._methodCallInterceptors;

        for (const interceptor of interceptors) {
            let status: StatusCode;
            try {
                status = await interceptor(context, callObject, this, coercedInputArguments);
            } catch (err) {
                if (err instanceof Error) {
                    warningLog("ERR in method interceptor", err.message);
                }
                callback?.(err as Error, { statusCode: StatusCodes.BadInternalError });
                return;
            }
            if (status !== StatusCodes.Good) {
                callback?.(null, {
                    statusCode: status,
                    outputArguments: [],
                    inputArgumentResults: coercedInputArguments?.map(() => status) || [],
                    inputArgumentDiagnosticInfos
                });
                return;
            }
        }
        this._executeCallBoundMethod(context, coercedInputArguments, inputArgumentDiagnosticInfos, callback);
    }

    /** invokes the bound method function and normalizes its result before answering */
    private _executeCallBoundMethod(
        context: ISessionContext,
        coercedInputArguments: Variant[],
        inputArgumentDiagnosticInfos: DiagnosticInfo[],
        callback: CallbackT<CallMethodResultOptions>
    ): void {
        try {
            this._asyncExecutionFunction?.call(
                this as UAMethodImpl,
                coercedInputArguments,
                context,
                (err: Error | null, callMethodResult?: CallMethodResultOptions) => {
                    if (err) {
                        /* c8 ignore start */
                        if (doDebug) {
                            debugLog(err.message);
                            debugLog(err);
                        }
                        /* c8 ignore stop */
                    }
                    callMethodResult = this._executeNormalizeResult(
                        callMethodResult,
                        coercedInputArguments,
                        inputArgumentDiagnosticInfos
                    );

                    // ── afterCall event ──
                    try {
                        (this as UAMethod).emit("afterCall", context, coercedInputArguments, callMethodResult);
                    } catch (afterCallErr) {
                        if (afterCallErr instanceof Error) {
                            warningLog("ERR in afterCall listener", afterCallErr.message);
                        }
                    }
                    callback?.(err, callMethodResult);
                }
            );
        } catch (err) {
            if (err instanceof Error) {
                warningLog("ERR in method  handler", err.message);
                warningLog(err.stack);
            }
            callback?.(err as Error, { statusCode: StatusCodes.BadInternalError });
        }
    }

    /** fills the result fields the method left unset: status, output args, per-input-argument results and diagnostics */
    private _executeNormalizeResult(
        callMethodResult: CallMethodResultOptions | undefined,
        coercedInputArguments: Variant[],
        inputArgumentDiagnosticInfos: DiagnosticInfo[]
    ): CallMethodResultOptions {
        callMethodResult = callMethodResult || {};
        callMethodResult.statusCode = callMethodResult.statusCode || StatusCodes.Good;
        callMethodResult.outputArguments = callMethodResult.outputArguments || [];
        callMethodResult.inputArgumentResults =
            callMethodResult.inputArgumentResults?.length === coercedInputArguments?.length
                ? callMethodResult.inputArgumentResults
                : coercedInputArguments?.map(() => StatusCodes.Good);
        callMethodResult.inputArgumentDiagnosticInfos =
            callMethodResult.inputArgumentDiagnosticInfos || inputArgumentDiagnosticInfos;
        return callMethodResult;
    }

    public clone(options: CloneOptions, optionalFilter?: CloneFilter, extraInfo?: CloneExtraInfo): UAMethod {
        assert(!options.componentOf || options.componentOf, "trying to create an orphan method ?");

        const addressSpace = this.addressSpace as AddressSpacePrivate;
        options = {
            ...options,
            methodDeclarationId: this.nodeId
        };
        options.references = options.references || [];

        _handle_hierarchy_parent(addressSpace, options.references, options);

        if (!extraInfo) {
            extraInfo = makeDefaultCloneExtraInfo(this);
        }
        const clonedMethod = _clone(this, UAMethodImpl, options, optionalFilter || defaultCloneFilter, extraInfo) as UAMethodImpl;

        clonedMethod._asyncExecutionFunction = this._asyncExecutionFunction;
        clonedMethod._getExecutableFlag = this._getExecutableFlag;

        if (options.componentOf) {
            const m = options.componentOf.getMethodByName(clonedMethod.browseName.name || "");
            assert(m);
        }
        return clonedMethod as UAMethod;
    }

    private _getArguments(name: string): Argument[] {
        assert(name === "InputArguments" || name === "OutputArguments");
        const argsVariable = this.getPropertyByName(name);
        if (!argsVariable) {
            return [];
        }

        assert(argsVariable.nodeClass === NodeClass.Variable);

        const args = (argsVariable as UAVariable).readValue().value.value;
        if (!args) {
            return [];
        }
        // a list of extension object
        assert(Array.isArray(args));
        assert(args.length === 0 || UAMethodImpl.checkValidArgument(args[0]));
        return args;
    }
}

import { withCallback } from "thenify-ex";

UAMethodImpl.prototype.execute = withCallback(UAMethodImpl.prototype.execute);
