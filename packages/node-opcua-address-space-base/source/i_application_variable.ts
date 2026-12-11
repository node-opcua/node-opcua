import type { DataType } from "node-opcua-basic-types";
import type { QualifiedName, QualifiedNameLike } from "node-opcua-data-model";
import type { DataValue } from "node-opcua-data-value";
import type { NodeId } from "node-opcua-nodeid";
import type { NumericRange } from "node-opcua-numeric-range";
import type { StatusCode } from "node-opcua-status-code";
import type { Variant, VariantLike } from "node-opcua-variant";
import type { ISessionContext } from "./session_context.js";

/**
 * How a Variable is bound to the application, in the forms every address space honours in
 * full: a getter that answers at once, a getter that answers later, or a function that
 * refreshes the value. A form one address space would have to ignore is deliberately absent.
 */
export type ApplicationVariableBinding =
    | {
          /** answers the value at once */
          get: () => Variant;
          /** takes a value written by a client; returns the status of the write */
          set?: (value: Variant) => StatusCode;
          timestamped_get?: undefined;
          timestamped_set?: undefined;
          refreshFunc?: undefined;
      }
    | {
          /** answers the value and its timestamps, now or later */
          timestamped_get: (() => DataValue) | (() => Promise<DataValue>);
          get?: undefined;
          set?: undefined;
          timestamped_set?: undefined;
          refreshFunc?: undefined;
      }
    | {
          /** reads the value from its source and hands it to the callback */
          refreshFunc: (callback: (err: Error | null, dataValue?: DataValue) => void) => void;
          get?: undefined;
          set?: undefined;
          timestamped_get?: undefined;
          timestamped_set?: undefined;
      };

/**
 * What a Variable is to application code: what it binds, reads and writes, whichever
 * address space holds the node. Declared by both kinds of Variable, so code that needs no
 * more than this takes either one without a cast.
 */
export interface IApplicationVariable {
    readonly nodeId: NodeId;
    readonly browseName: QualifiedName;
    readonly dataType: NodeId;
    readonly valueRank: number;
    /** the built-in type the DataType stands for, the one a value of this Variable carries */
    getBasicDataType(): DataType;
    readValue(context?: ISessionContext | null, indexRange?: NumericRange, dataEncoding?: QualifiedNameLike | null): DataValue;
    setValueFromSource(value: VariantLike, statusCode?: StatusCode, sourceTimestamp?: Date): void;
    /** without `overwrite`, binding a Variable that is already bound is refused */
    bindVariable(options: ApplicationVariableBinding, overwrite?: boolean): void;
}
