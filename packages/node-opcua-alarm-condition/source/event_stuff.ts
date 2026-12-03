import { make_warningLog } from "node-opcua-debug";
import type { NodeId } from "node-opcua-nodeid";
import { lowerFirstLetter } from "node-opcua-utils";
import type { Variant } from "node-opcua-variant";

const warningLog = make_warningLog("event_stuff");

export interface TVariant<T> extends Variant {
    value: T;
}
export interface TTwoStateStatus extends TVariant<string> {
    id: TVariant<boolean>;
}
export interface EventStuff {
    conditionId: TVariant<NodeId>;
    eventType: TVariant<NodeId>;
    eventId: TVariant<Buffer>;
    retain: TVariant<boolean>;
    activeState: TTwoStateStatus;
    ackedState: TTwoStateStatus;
    confirmedState: TTwoStateStatus;
    conditionName?: TVariant<string>;
}

/**
 * @private
 */
export function fieldsToJson(fields: string[], eventFields: Variant[], flat?: boolean): EventStuff {
    function setProperty(_data: Record<string, unknown>, fieldName: string, value: Variant) {
        let name: string;
        if (!fieldName || value === null || value === undefined) {
            return;
        }
        if (!flat) {
            const f = fieldName.split(".");
            if (f.length === 1) {
                fieldName = lowerFirstLetter(fieldName);
                _data[fieldName] = value;
            } else {
                for (let i = 0; i < f.length - 1; i++) {
                    name = lowerFirstLetter(f[i]);
                    _data[name] = _data[name] || Object.create(null);
                    _data = _data[name] as Record<string, unknown>;
                }
                name = lowerFirstLetter(f[f.length - 1]);
                _data[name] = value;
            }
        } else {
            const name = fieldName.split(".").map(lowerFirstLetter).join(".");
            _data[name] = value;
        }
    }
    if (fields.length > eventFields.length) {
        warningLog("warning fields.length !==  eventFields.length", fields.length, eventFields.length);
    }

    // use this Object.create(null) to construct an object with no prototype
    // so that we immune from prototype pollution
    const data: Record<string, unknown> = Object.create(null);
    // biome-ignore lint/suspicious/noProto: deliberate sanity check that Object.create(null) has no prototype (prototype-pollution defense)
    if (data.__proto__) {
        throw new Error("expecting  __proto__ to be undefined");
    }

    for (let index = 0; index < fields.length; index++) {
        const variant = eventFields[index];
        setProperty(data, fields[index], variant);
    }

    return data as unknown as EventStuff;
}
