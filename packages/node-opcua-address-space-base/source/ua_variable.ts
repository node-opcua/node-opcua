import type {
    AttributeIds,
    CallbackT,
    DataType,
    PreciseClock,
    StatusCode,
    StatusCodeCallback,
    UInt32
} from "node-opcua-basic-types";
import type { NodeClass, QualifiedNameLike } from "node-opcua-data-model";
import type { DataValue } from "node-opcua-data-value";
import type { ExtensionObject } from "node-opcua-extension-object";
import type { NodeId, NodeIdLike } from "node-opcua-nodeid";
import type { NumericRange } from "node-opcua-numeric-range";

import type {
    HistoryReadDetails,
    HistoryReadResult,
    ReadAtTimeDetails,
    ReadEventDetails,
    ReadProcessedDetails,
    ReadRawModifiedDetails,
    WriteValueOptions
} from "node-opcua-types";
import type { Variant, VariantLike } from "node-opcua-variant";
import type { BaseNode, BaseNodeEvents, IPropertyAndComponentHolder, ListenerSignature } from "./base_node.js";
import type { BindVariableOptions } from "./bind_variable.js";
//
import type { CloneExtraInfo, CloneFilter, CloneOptions } from "./clone_options.js";
import type { HistoryStore } from "./history_store.js";
import type { IApplicationVariable } from "./i_application_variable.js";
import type { ContinuationData, ISessionContext } from "./session_context.js";
import type { UADataType } from "./ua_data_type.js";
import type { UAVariableType } from "./ua_variable_type.js";

export interface IVariableHistorian {
    /**
     * push a new value into the history for this variable
     * the method should take a very small amount of time and not
     * directly write to the underlying database
     * @param newDataValue
     */
    push(newDataValue: DataValue): Promise<void>;

    /**
     * enforce the domain rule that source timestamps arrive in increasing order (a value
     * that does not gets its picoseconds artificially incremented). The core calls it before
     * handing a value to a history store, so the rule stays in the core, before the port.
     * Optional: a custom historian that does not implement it keeps its own behavior.
     *
     * @param newDataValue the value about to be stored; its `sourcePicoseconds` may be
     *        incremented in place to keep the ordering
     */
    ensureMonotonic?(newDataValue: DataValue): void;

    /**
     * Extract a series of dataValue from the History database for this value
     * @param historyReadRawModifiedDetails
     * @param maxNumberToExtract
     * @param isReversed
     * @param reverseDataValue
     * @param callback
     */
    extractDataValues(
        historyReadRawModifiedDetails: ReadRawModifiedDetails,
        maxNumberToExtract: number,
        isReversed: boolean,
        reverseDataValue: boolean,
        callback: (err: Error | null, dataValue?: DataValue[]) => void
    ): void;

    /**
     * Find the most recent raw data value with a sourceTimestamp strictly before `date`.
     *
     * Used to compute a Bounding Value (OPC 10000-11 6.5.3.2 and 3.1.2) when a HistoryRead
     * with ReadRawModifiedDetails.returnBounds set finds no raw value exactly at the start
     * or end of the requested time domain. Returns null when no such value exists.
     *
     * Optional: a historian that does not implement it causes the bound to be reported as
     * Bad_BoundNotSupported instead of being computed.
     */
    findBoundBefore?(date: Date): DataValue | null;

    /**
     * Find the oldest raw data value with a sourceTimestamp strictly after `date`.
     *
     * See findBoundBefore.
     */
    findBoundAfter?(date: Date): DataValue | null;

    /*    extractDataValues(
          historyReadRawModifiedDetails: ReadRawModifiedDetails,
          maxNumberToExtract: number,
          isReversed: boolean,
          reverseDataValue: boolean
        ): Promise<DataValue[]>;
    */
}

export interface IVariableHistorianOptions {
    maxOnlineValues?: number;
    historian?: IVariableHistorian;
    /**
     * a history store (port) to read and write the history of this variable, instead of
     * the default in-memory historian. When omitted, the store installed on the address
     * space with `installHistoryStore` is used, if any.
     *
     * @example
     * ```ts
     * addressSpace.installHistoricalDataNode(variable, { store: new InMemoryHistoryStore() });
     * ```
     *
     * @see HistoryStore
     */
    store?: HistoryStore;
}
/**
 * options of `AddressSpace.installHistoricalDataNode`: either the in-memory historian
 * options (`maxOnlineValues`, `historian`, `store`) or a custom `historian` directly.
 * @see IVariableHistorianOptions.store
 */
export type IHistoricalDataNodeOptions = IVariableHistorianOptions | { historian: IVariableHistorian };

export interface VariableAttributes {
    dataType: NodeId;
    valueRank: number;
    minimumSamplingInterval: number;
}
export interface EnumValue2 {
    name: string;
    value: number;
}
export interface BindExtensionObjectOptions {
    createMissingProp?: boolean;
    force?: boolean;
}

export interface IVariableDataTypeChange {
    changeDataType(newDataType: NodeIdLike, newValue?: VariantLike): void;
}
export interface UAVariableEvents extends BaseNodeEvents {
    value_changed: (newDataValue: DataValue, index_range?: NumericRange | null) => void;
    semantic_changed: () => void;
}
export interface UAVariable<T extends UAVariableEvents & ListenerSignature<T> = UAVariableEvents>
    extends BaseNode<T>,
        VariableAttributes,
        IVariableDataTypeChange,
        IPropertyAndComponentHolder,
        IApplicationVariable {
    readonly nodeClass: NodeClass.Variable;
    readonly parent: BaseNode | null;
    readonly dataTypeObj: UADataType;
    semantic_version: number;

    // Concrete node types (and their generic *T variants) bind this to whatever ExtensionObject
    // subclass their DataType implies, and narrow/widen it independently across the address-space
    // package — typing it as ExtensionObject here breaks that narrowing (tried it: multiple-interface
    // merge conflicts in ua_two_state_variable.ts, assignment errors in server_engine.ts).
    // biome-ignore lint/suspicious/noExplicitAny: see comment above
    $extensionObject?: any;

    get typeDefinitionObj(): UAVariableType;
    get typeDefinition(): NodeId;

    // variable attributes
    dataType: NodeId;

    /**
     * returns the basic type of the variable that correspond to the dataType,
     * that will be used in the dataValue.value.dataType property.
     */
    getBasicDataType(): DataType;

    /**
     * Whether a value could be written to this variable, judged on its shape alone:
     * the DataType, the ValueRank and the ArrayDimensions. Returns Good, or the status
     * a write would have been rejected with.
     *
     * This does not consider access level, user rights or the value's range; it answers
     * the narrower question of whether the Variant fits the variable at all.
     */
    checkVariantCompatibility(value: Variant): StatusCode;

    /**
     * The **AccessLevel Attribute** is used to indicate how the Value of a Variable can be accessed
     * (read/write) and if it contains current and/or historic data.
     *
     * The AccessLevel does not take any user access rights into account, i.e. although the Variable is
     * writable this may be restricted to a certain user / user group.
     *
     * The {{link:AccessLevelType}}
     */
    accessLevel: number;
    /**
     * The UserAccessLevel Attribute is used to indicate how the Value of a Variable can be accessed
     * (read/write) and if it contains current or historic data taking user access rights into account.
     *
     * The AccessLevelType is defined in 8.57.
     */
    userAccessLevel?: number;

    /**
     * This Attribute indicates whether the Value Attribute of the Variable is an array and how many dimensions
     * the array has.
     * It may have the following values:
     *
     *  * n > 1                     : the Value is an array with the specified number of dimensions.
     *  * OneDimension (1):           The value is an array with one dimension.
     *  * OneOrMoreDimensions (0):    The value is an array with one or more dimensions.
     *  * Scalar (-1):                The value is not an array.
     *  * Any (-2):                   The value can be a scalar or an array with any number of dimensions.
     *  * ScalarOrOneDimension (-3):  The value can be a scalar or a one dimensional array.
     *
     *  NOTE:
     *  * All DataTypes are considered to be scalar, even if they have array-like semantics like ByteString and String.
     */
    valueRank: number;

    /**
     * The MinimumSamplingInterval Attribute indicates how 'current' the Value of the Variable will
     * be kept.
     *
     * It specifies (in milliseconds) how fast the Server can reasonably sample the value
     * for changes (see Part 4 for a detailed description of sampling interval).
     *
     * A MinimumSamplingInterval of 0 indicates that the Server is to monitor the item continuously.
     *
     * A MinimumSamplingInterval of -1 means indeterminate.
     */
    minimumSamplingInterval: number;

    /**
     * This Attribute specifies the length of each dimension for an array value.
     *
     * - The Attribute is intended to describe the capability of the Variable, not the current size.
     * - The number of elements shall be equal to the value of the `valueRank` Attribute.
     * - Shall be null if `valueRank` <=0.
     * - A value of 0 for an individual dimension indicates that the dimension has a variable length.
     *
     *  **example**
     *
     *
     *   For example, if a Variable is defined by the following javascript array with 346 Int32 elements:
     *
     *   `const myArray = new Array(346).fill(0);`
     *
     *   then:
     *   * `DataType` would point to an `Int32`
     *   * the Variable's `valueRank` has the value 1 and,
     *   * the `arrayDimensions` is an array with one entry having the value 346.
     *
     *  ```javascript
     *  {
     *    dataType: "Int32",
     *    valueRank: 1,
     *    arrayDimensions: [346]
     * }
     *  ```
     *
     *
     * **Note**: the maximum length of an array transferred on the wire is 2147483647 (max Int32)
     *     and a multidimensional array is encoded as a one dimensional array.
     *
     */
    arrayDimensions: UInt32[] | null;

    /**
     * The `historizing` attribute indicates whether the server is actively collecting data for the
     * history of the variable.
     *
     * This differs from the `accessLevel` Attribute which identifies if the variable has any historical data.
     *
     * A value of **true** indicates that the server is actively collecting data.
     *
     * A value of **false** indicates the server is not actively collecting data.
     *
     * Default value is **false**.
     */
    historizing: boolean;

    /**
     * the history store (outbound port) this variable reads and writes its history through,
     * when one is installed. When undefined, the legacy `varHistorian` in-memory path is used.
     *
     * A store is installed either address-space-wide, with `installHistoryStore`, or per
     * variable, with the `store` option of `installHistoricalDataNode`.
     *
     * @see HistoryStore
     */
    historyStore?: HistoryStore;

    /**
     * returns true if the `accessLevel` flag allows the variable to be readable in the specified context.
     * @param context
     */
    isReadable(context: ISessionContext): boolean;

    /**
     * returns true if the `userAccessLevel` flag allows the variable to be readable in the specified context.
     * @param context
     */
    isUserReadable(context: ISessionContext): boolean;

    /**
     * returns true if the `accessLevel` flag allows the variable to be writeable in the specified context.
     * @param context
     */
    isWritable(context: ISessionContext): boolean;

    /**
     * returns true if the `userAccessLevel` flag allows the variable to be writeable in the specified context.
     * @param context
     */
    isUserWritable(context: ISessionContext): boolean;

    /**
     * the status a Read of the Value gives `context`, without reading the value: Good, or the status
     * {@link readValue} returns in place of the value (BadSecurityModeInsufficient, BadNotReadable,
     * BadUserAccessDenied), from the same checks in the same order. Every path that hands a value of
     * this Variable to a session (Read, the samples and the change notifications of a subscription)
     * asks this.
     */
    readValueStatus(context?: ISessionContext | null): StatusCode;

    /***
     * from OPC.UA.Spec 1.02 part 4
     *  5.10.2.4 StatusCodes
     *  Table 51 defines values for the operation level statusCode contained in the DataValue structure of
     *  each values element. Common StatusCodes are defined in Table 166.
     *
     *  **Read Operation Level Result Codes**
     *
     *  |Symbolic Id                 | Description|
     *  |----------------------------|----------------------------------------|
     *  |BadNodeIdInvalid            | The syntax of the node id is not valid.|
     *  |BadNodeIdUnknown            | The node id refers to a node that does not exist in the server address space.|
     *  |BadAttributeIdInvalid       | BadAttributeIdInvalid The attribute is not supported for the specified node.|
     *  |BadIndexRangeInvalid        | The syntax of the index range parameter is invalid.|
     *  |BadIndexRangeNoData         | No data exists within the range of indexes specified.|
     *  |BadDataEncodingInvalid      | The data encoding is invalid. This result is used if no dataEncoding can be applied because an Attribute other than Value was requested or the DataType of the Value Attribute is not a subtype of the Structure DataType. |
     *  |BadDataEncodingUnsupported  | The server does not support the requested data encoding for the node. This result is used if a dataEncoding can be applied but the passed data encoding is not known to the Server.|
     *  |BadNotReadable              | The access level does not allow reading or subscribing to the Node.|
     *  |BadUserAccessDenied         | User does not have permission to perform the requested operation. (table 165)|
     *  | BadSecurityModeInsufficient | The operation is not permitted over the current secure channel. |
     *  | BadInsufficientPrivileges   | The user does not have enough privileges to perform the requested operation.
     */
    readValue(context?: ISessionContext | null, indexRange?: NumericRange, dataEncoding?: QualifiedNameLike | null): DataValue;

    readValueAsync(context: ISessionContext | null): Promise<DataValue>;
    /**
     * @param clock the time this read is made at, read from the clock when omitted: the server timestamp of a
     *              value a refreshFunc hands back at once. A sampler that reads many variables in one pass reads
     *              the clock once for all of them.
     */
    readValueAsync(context: ISessionContext | null, callback: CallbackT<DataValue>, clock?: PreciseClock): void;

    isEnumeration(): boolean;

    isExtensionObject(): boolean;

    /**
     *
     */
    readEnumValue(): EnumValue2;

    /**
     *
     * **precondition**:
     *    UAVariable must have a dataType deriving from "Enumeration"
     */
    writeEnumValue(value: string | number): void;

    readAttribute(
        context: ISessionContext | null,
        attributeId: AttributeIds,
        indexRange?: NumericRange,
        dataEncoding?: QualifiedNameLike | null
    ): DataValue;

    setValueFromSource(value: VariantLike, statusCode?: StatusCode, sourceTimestamp?: Date): void;

    writeValue(
        context: ISessionContext,
        dataValue: DataValue,
        indexRange: string | NumericRange | null,
        callback: StatusCodeCallback
    ): void;

    writeValue(context: ISessionContext, dataValue: DataValue, callback: StatusCodeCallback): void;

    writeValue(context: ISessionContext, dataValue: DataValue, indexRange?: string | NumericRange | null): Promise<StatusCode>;

    /**
     * @param context the session context of the read that asks for the refresh, given to the
     *                refreshFunc of the Variable; undefined when it does not come from a session
     */
    asyncRefresh(oldestDate: PreciseClock, callback: CallbackT<DataValue>, context?: ISessionContext): void;

    asyncRefresh(oldestDate: PreciseClock): Promise<DataValue>;

    /**
     * write a variable attribute (callback version)
     * @param context
     * @param writeValue
     * @param callback
     *
     * **example**
     *
     *  ```javascript
     *    const writeValue = {
     *       attributeId: AttributeIds.Value,
     *       dataValue: new DataValue({
     *           statusCode: StatusCodes.Good,
     *           sourceTimestamp: new Date(),
     *           value: new Variant({ dataType: DataType.Double, value: 3.14 })
     *       }),
     *       nodeId
     *    };
     *  myVariable.writeAttribute(context,writeValue,(err, statusCode) => {
     *     if (err) { console.log("Write has failed"); return; }
     *     console.log("write statusCode = ",statusCode.toString());
     *  });
     *  ```
     *
     */
    writeAttribute(context: ISessionContext | null, writeValue: WriteValueOptions, callback: StatusCodeCallback): void;
    /**
     * write a variable attribute (async/await version)
     * @param context
     * @param writeValue
     *
     *
     * **example**
     *
     * ```javascript
     * try {
     *    const writeValue = {
     *       attributeId: AttributeIds.Value,
     *       dataValue: new DataValue({
     *           statusCode: StatusCodes.Good,
     *           sourceTimestamp: new Date(),
     *           value: new Variant({ dataType: DataType.Double, value: 3.14 })
     *       }),
     *       nodeId
     *    };
     *    const statusCode = await myVariable.writeAttribute(context,writeValue);
     * } catch(err) {
     *   console.log("Write has failed");
     *   return;
     * }
     * console.log("write statusCode = ", statusCode.toString());
     *  ```
     *
     */
    writeAttribute(context: ISessionContext | null, writeValue: WriteValueOptions): Promise<StatusCode>;

    // advanced
    touchValue(updateNow?: PreciseClock): void;

    bindVariable(options?: BindVariableOptions, overwrite?: boolean): void;

    bindExtensionObject(
        optionalExtensionObject?: ExtensionObject | ExtensionObject[],
        options?: BindExtensionObjectOptions
    ): ExtensionObject | ExtensionObject[] | null;

    bindExtensionObjectScalar(
        optionalExtensionObject?: ExtensionObject,
        options?: BindExtensionObjectOptions
    ): ExtensionObject | null;

    bindExtensionObjectArray(
        optionalExtensionObjectArray?: ExtensionObject[],
        options?: BindExtensionObjectOptions
    ): ExtensionObject[] | null;

    installExtensionObjectVariables(): void;

    historyRead(
        context: ISessionContext,
        historyReadDetails:
            | HistoryReadDetails
            | ReadRawModifiedDetails
            | ReadEventDetails
            | ReadProcessedDetails
            | ReadAtTimeDetails,
        indexRange: NumericRange | null,
        dataEncoding: QualifiedNameLike | null,
        continuationData: ContinuationData
    ): Promise<HistoryReadResult>;

    historyRead(
        context: ISessionContext,
        historyReadDetails:
            | HistoryReadDetails
            | ReadRawModifiedDetails
            | ReadEventDetails
            | ReadProcessedDetails
            | ReadAtTimeDetails,
        indexRange: NumericRange | null,
        dataEncoding: QualifiedNameLike | null,
        continuationData: ContinuationData,
        callback: CallbackT<HistoryReadResult>
    ): void;

    clone(options: CloneOptions, optionalFilter?: CloneFilter, extraInfo?: CloneExtraInfo): UAVariable;
}
