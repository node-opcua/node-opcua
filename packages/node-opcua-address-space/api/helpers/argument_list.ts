/**
 * @module node-opcua-address-space
 */

import type { IAddressSpace, UAMethod, UAObject } from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import { decodeArray, encodeArray } from "node-opcua-basic-types";
import { type BinaryStream, BinaryStreamSizeCalculator, type OutputBinaryStream } from "node-opcua-binary-stream";
import { DataTypeIds } from "node-opcua-constants";
import { NodeClass } from "node-opcua-data-model";
import { checkDebugFlag, make_debugLog, make_warningLog } from "node-opcua-debug";
import { type BasicTypeDefinition, findBuiltInType } from "node-opcua-factory";
import { coerceNodeId, type NodeId, resolveNodeId } from "node-opcua-nodeid";
import type { Argument } from "node-opcua-service-call";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import { DataType, type Variant, VariantArrayType } from "node-opcua-variant";

const debugLog = make_debugLog("argument_list");
const warningLog = make_warningLog("argument_list");
const doDebug = checkDebugFlag("argument_list");

function myfindBuiltInType(dataType: DataType): BasicTypeDefinition {
    return findBuiltInType(DataType[dataType]);
}
export interface ArgumentDef {
    dataType: DataType;
    valueRank?: undefined | number;
}
export function encodeArgumentList(definition: ArgumentDef[], args: unknown[], stream: OutputBinaryStream): void {
    assert(definition.length === args.length);

    assert(Array.isArray(definition));
    assert(Array.isArray(args));
    assert(definition.length === args.length);
    assert(definition.length >= 0);

    // we only encode arguments by following the definition

    for (let i = 0; i < definition.length; i++) {
        const def = definition[i];
        const value = args[i];

        const encodeFunc = myfindBuiltInType(def.dataType).encode;
        if (!encodeFunc) {
            throw new Error(
                "This BaseDataType cannot be encoded because it has no definition.\n" +
                    "Please construct a BaseDataType({definition : [{dataType: DataType.UInt32 }]});"
            );
        }
        // assert((def.valueRank === -1) || (def.valueRank === 0));

        // todo : handle -3 -2
        const isArray = def.valueRank && (def.valueRank === 1 || def.valueRank !== -1);

        if (isArray) {
            encodeArray(value as unknown[], stream, encodeFunc);
        } else {
            encodeFunc(value, stream);
        }
    }
}
/**
 * @deprecated use {@link encodeArgumentList} instead.
 */
export const encode_ArgumentList = encodeArgumentList;

export function decodeArgumentList(definition: ArgumentDef[], stream: BinaryStream): unknown[] {
    /* c8 ignore start */
    if (!Array.isArray(definition)) {
        throw new Error(
            "This BaseDataType cannot be decoded because it has no definition.\n" +
                "Please construct a BaseDataType({definition : [{dataType: DataType.UInt32 }]});"
        );
    }
    /* c8 ignore stop */

    const args: unknown[] = [];
    let value: unknown;

    for (const def of definition) {
        const decodeFunc = myfindBuiltInType(def.dataType).decode;
        if (!decodeFunc) {
            throw new Error(
                "This BaseDataType cannot be decoded because it has no definition.\n" +
                    "Please construct a BaseDataType({definition : [{dataType: DataType.UInt32 }]});"
            );
        }
        // assert(def.valueRank === -1 || def.valueRank==0);
        // todo : handle -3 -2
        // xx assert(def.valueRank === -1 || def.valueRank==0);
        const isArray = def.valueRank === 1 || def.valueRank === -1;

        if (isArray) {
            value = decodeArray(stream, decodeFunc);
        } else {
            value = decodeFunc(stream);
        }
        args.push(value);
    }
    return args;
}
/**
 * @deprecated use {@link decodeArgumentList} instead.
 */
export const decode_ArgumentList = decodeArgumentList;

export function binaryStoreSize_ArgumentList(description: ArgumentDef[], args: unknown[]): number {
    assert(Array.isArray(description));
    assert(Array.isArray(args));
    assert(args.length === description.length);

    const stream = new BinaryStreamSizeCalculator();
    encodeArgumentList(description, args, stream);
    return stream.length;
}

export function getMethodDeclaration_ArgumentList(
    addressSpace: IAddressSpace,
    objectId: NodeId,
    methodId: NodeId
): { statusCode: StatusCode; methodDeclaration?: UAMethod } {
    // find object in address space
    const obj = addressSpace.findNode(objectId) as UAObject;
    if (!obj) {
        /* c8 ignore next */
        doDebug && debugLog("cannot find node ", objectId.toString());

        return { statusCode: StatusCodes.BadNodeIdUnknown };
    }
    let objectMethod = obj.getMethodById(methodId) as UAMethod;
    if (!objectMethod) {
        // the method doesn't belong to the object, nevertheless
        // the method can be called
        objectMethod = addressSpace.findNode(methodId) as UAMethod;
        if (!objectMethod || objectMethod.nodeClass !== NodeClass.Method) {
            warningLog("cannot find method with id", methodId.toString(), "object Id = ", objectId.toString());
            return { statusCode: StatusCodes.BadMethodInvalid };
        }
    }

    const methodDeclarationId = objectMethod.methodDeclarationId;
    const methodDeclaration = addressSpace.findNode(methodDeclarationId) as UAMethod;
    if (!methodDeclaration) {
        //  return {statusCode: StatusCodes.BadMethodInvalid};
        return { statusCode: StatusCodes.Good, methodDeclaration: objectMethod };
    }
    /* c8 ignore start */
    if (methodDeclaration.nodeClass !== NodeClass.Method) {
        throw new Error("Expecting a Method here");
    }
    /* c8 ignore stop */
    return { statusCode: StatusCodes.Good, methodDeclaration };
}

function checkValueRank(argDefinition: Argument, arg: Variant) {
    const isArray = arg.arrayType === VariantArrayType.Array;
    const isMatrix = arg.arrayType === VariantArrayType.Matrix;

    if (argDefinition.valueRank > 0) {
        if (argDefinition.valueRank === 1) {
            if (!isArray) {
                return false;
            }
        } else {
            if (!isMatrix) {
                return false;
            }
        }
    } else if (argDefinition.valueRank === -1) {
        // SCALAR
        if (isArray || isMatrix) {
            return false;
        }
    } else if (argDefinition.valueRank === -2) {
        // ANY
    } else if (argDefinition.valueRank === -3) {
        // Scalar or OneDim
        if (isMatrix) {
            return false;
        }
    } else if (argDefinition.valueRank === 0) {
        // array or matrix
        if (!isArray && !isMatrix) {
            return false;
        }
    }
    return true;
}
/**
 * @private
 */
export function isArgumentValid(addressSpace: IAddressSpace, argDefinition: Argument, arg: Variant): boolean {
    assert(Object.hasOwn(argDefinition, "dataType"));
    assert(Object.hasOwn(argDefinition, "valueRank"));

    const argDefDataType = addressSpace.findDataType(argDefinition.dataType);
    const argDataType = addressSpace.findDataType(resolveNodeId(arg.dataType));

    /* c8 ignore start */
    if (!argDefDataType) {
        /* c8 ignore next */
        doDebug && debugLog("dataType ", argDefinition.dataType.toString(), "doesn't exist");
        return false;
    }
    /* c8 ignore stop */

    if (argDefinition.valueRank >= 0 && arg.dataType === DataType.Null) {
        // this is valid to receive an empty array ith DataType.Null;
        return true;
    }

    if (!checkValueRank(argDefinition, arg)) {
        return false;
    }

    /* c8 ignore start */
    if (!argDataType) {
        doDebug && debugLog(" cannot find dataType ", arg.dataType, resolveNodeId(arg.dataType));
        doDebug && debugLog(" arg = ", arg.toString());
        doDebug && debugLog(" def =", argDefinition.toString());
        return false;
    }
    /* c8 ignore stop */

    /* c8 ignore start */
    if (doDebug) {
        doDebug && debugLog(" checking argDefDataType ", argDefDataType.toString());
        doDebug && debugLog(" checking argDataType ", argDataType.toString());
    }
    /* c8 ignore stop */

    if (argDataType.nodeId.value === argDefDataType?.nodeId.value) {
        return true;
    }

    // check that dataType is of the same type (derived )
    if (argDefDataType.isSubtypeOf(argDataType)) {
        // like argDefDataType IntegerId and argDataType Uint32
        return true;
    }
    if (argDataType.isSubtypeOf(argDefDataType)) {
        // like argDefDataType BaseDataType and argDataType any Type
        return true;
    }

    // special case for Enumeration
    if (arg.dataType === DataType.Int32) {
        const enumDataType = addressSpace.findDataType(coerceNodeId(DataTypeIds.Enumeration));
        if (enumDataType && argDefDataType.isSubtypeOf(enumDataType)) {
            return true;
        }
    }
    return false;
}

/**
 */
export function verifyArguments_ArgumentList(
    addressSpace: IAddressSpace,
    methodInputArguments: Argument[],
    inputArguments: Variant[]
): {
    inputArgumentResults?: StatusCode[];
    statusCode: StatusCode;
} {
    const inputArgumentResults: StatusCode[] = methodInputArguments.map((methodInputArgument, index) => {
        const argument = inputArguments?.[index];
        if (!argument) {
            return StatusCodes.BadNoData;
        } else if (!isArgumentValid(addressSpace, methodInputArgument, argument)) {
            return StatusCodes.BadTypeMismatch;
        } else {
            return StatusCodes.Good;
        }
    });

    if (methodInputArguments.length > inputArguments.length) {
        /* c8 ignore start */
        doDebug &&
            debugLog(
                "verifyArguments_ArgumentList " +
                    "\n       The client did  specify too many input arguments for the method.  " +
                    "\n        expected : " +
                    methodInputArguments.length +
                    "" +
                    "\n        actual   : " +
                    inputArguments.length
            );
        /* c8 ignore stop */

        return { inputArgumentResults, statusCode: StatusCodes.BadArgumentsMissing };
    }

    if (methodInputArguments.length < inputArguments.length) {
        /* c8 ignore start */
        doDebug &&
            debugLog(
                " verifyArguments_ArgumentList " +
                    "\n        The client did not specify all of the input arguments for the method. " +
                    "\n        expected : " +
                    methodInputArguments.length +
                    "" +
                    "\n        actual   : " +
                    inputArguments.length
            );
        /* c8 ignore stop */

        return { inputArgumentResults, statusCode: StatusCodes.BadTooManyArguments };
    }

    // OPC 10000-4 v1.05.07 §5.12.2 (Call): when one of the input arguments is not valid the
    // operation statusCode is BadInvalidArgument and inputArgumentResults[i]
    // carries the per-argument reason (BadTypeMismatch for a wrong DataType or
    // ValueRank, BadOutOfRange for a value outside the range). A per-argument
    // code is never promoted to the operation level (CTT Method Call Err-004,
    // Subscription Durable Err-004).
    const hasInvalidArgument = inputArgumentResults.some((s) => s.isNotGood());
    const statusCode = hasInvalidArgument ? StatusCodes.BadInvalidArgument : StatusCodes.Good;

    return {
        inputArgumentResults,
        statusCode
    };
}
