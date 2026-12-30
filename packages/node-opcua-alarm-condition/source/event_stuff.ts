import { make_warningLog } from "node-opcua-debug";
import type { NodeId } from "node-opcua-nodeid";
import { lowerFirstLetter, setOwnProperty } from "node-opcua-utils";
import { Variant } from "node-opcua-variant";

const warningLog = make_warningLog("event_stuff");

/** has every member of a Variant: a nested field cannot use one of these names */
const variantMembers = new Variant();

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
 * Convert the fields of an event to an object: the value of `ActiveState` goes to `activeState`,
 * and the value of `ActiveState.Id` to `activeState.id`, a property of the variant of `ActiveState`.
 *
 * A nested field with the name of a member of the variant, for example `ActiveState.Value`, is skipped.
 *
 * @private
 */
export function fieldsToJson(fields: string[], eventFields: Variant[], flat?: boolean): EventStuff {
    function setProperty(data: Record<string, unknown>, fieldName: string, value: Variant) {
        if (!fieldName || value === null || value === undefined) {
            return;
        }
        const names = fieldName.split(".").map(lowerFirstLetter);
        if (flat) {
            setOwnProperty(data, names.join("."), value);
            return;
        }
        const lastName = names.pop() as string;
        let target = data;
        for (const name of names) {
            if (!canHold(target, name)) {
                return;
            }
            if (!Object.hasOwn(target, name)) {
                setOwnProperty(target, name, Object.create(null));
            }
            target = target[name] as Record<string, unknown>;
        }
        if (canHold(target, lastName)) {
            setOwnProperty(target, lastName, value);
        }
    }
    /** a level without a prototype was made here and takes every name, a variant keeps its own members */
    function canHold(target: unknown, name: string): boolean {
        if (target === null || typeof target !== "object") {
            return false;
        }
        return Object.getPrototypeOf(target) === null || !(name in variantMembers);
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
