/**
 * @module node-opcua-enum
 *
 */

/**
 * Represents an Item of an Enum.
 */
export class EnumItem {
    public key: string;
    public value: number;

    /**
     *
     * @param key the enum key
     * @param value the enum value
     */
    public constructor(key: string, value: number) {
        this.key = key;
        this.value = value;
    }

    /**
     * Checks if the EnumItem is the same as the passing object.
     *
     * @param  {EnumItem | String | Number} item The object to check with.
     * @return {Boolean}                          The check result.
     */
    public is(item: EnumItem | string | number): boolean {
        if (item instanceof EnumItem) {
            return this.value === item.value;
        } else if (typeof item === "string") {
            return this.key === item;
        } else {
            return this.value === item;
        }
    }

    /**
     * Checks if the flagged EnumItem has the passing object.
     *
     * @param  {EnumItem | String |Number} value The object to check with.
     * @return {Boolean}                            The check result.
     */
    public has(value: string | number | EnumItem): boolean {
        if (value instanceof EnumItem) {
            return (value.value & this.value) !== 0;
        } else if (typeof value === "string") {
            return this.key.indexOf(value) >= 0;
        } else {
            return (value & this.value) !== 0;
        }
    }

    /**
     * Returns String representation of this EnumItem.
     *
     * @return {String} String representation of this EnumItem.
     */
    public toString(): string {
        return this.key;
    }

    /**
     * Returns JSON object representation of this EnumItem.
     * @return {String} JSON object representation of this EnumItem.
     */

    public toJSON(): string {
        return this.key;
    }

    /**
     * Returns the value to compare with.
     * @return {String} The value to compare with.
     */

    public valueOf(): number {
        return this.value;
    }
}

function powerOfTwo(n: number): boolean {
    return !!(n && !(n & (n - 1)));
}
// check if enum is flaggable
function checkIsFlaggable(enums: EnumItem[]): boolean {
    for (const e of enums) {
        const value = +e.value;
        if (Number.isNaN(value)) {
            continue; // skipping none number value
        }
        if (value !== 0 && value !== 1 && !powerOfTwo(value)) {
            return false;
        }
    }
    return true;
}

export interface _TypescriptEnum {
    [key: string | number]: number | string;
}

/** Anything {@link Enum.get} accepts: an EnumItem, its name, or its numeric value. */
export type EnumItemLike = EnumItem | string | number;

export function adaptTypescriptEnum(map: _TypescriptEnum | string[]) {
    if (Array.isArray(map)) {
        // create map as flaggable enum
        return Object.fromEntries(map.map((key, i) => [key, 1 << i])) as _TypescriptEnum;
    }
    return map as _TypescriptEnum;
}

/**
 * @class Enum
 * @constructor
 * Represents an Enum with enum items.
 * @param {Array || Object}  map     This are the enum items.
 */
export class Enum {
    // Each EnumItem, under its name and under its value converted to a string.
    readonly #items = new Map<string, EnumItem>();
    private readonly enumItems: EnumItem[];
    private readonly _isFlaggable: boolean;

    constructor(map: _TypescriptEnum | string[]) {
        this.enumItems = [];
        let mm: _TypescriptEnum | null = null;
        let isFlaggable = null;
        if (Array.isArray(map)) {
            mm = adaptTypescriptEnum(map);
            isFlaggable = true;
        } else {
            mm = map;
        }

        for (const [key, val] of Object.entries(mm)) {
            if (typeof val !== "number") {
                continue;
            }
            const kv = new EnumItem(key, val);
            this.#setItem(key, kv);
            this.#setItem(val, kv);

            this.enumItems.push(kv);
        }

        if (!isFlaggable) {
            isFlaggable = checkIsFlaggable(this.enumItems);
        }
        this._isFlaggable = isFlaggable;
    }

    public get isFlaggable(): boolean {
        return this._isFlaggable;
    }
    /**
     * Returns the appropriate EnumItem.

     * @param  key The object to get with.
     * @return the get result.
     */
    public get(key: EnumItemLike): EnumItem | null {
        if (key instanceof EnumItem) {
            if (!this.#getItem(key.key)) {
                throw new Error("Invalid key");
            }
            return key;
        }

        if (key === null || key === undefined) {
            return null;
        }
        const item = this.#getItem(key);
        if (item) {
            return item;
        } else if (this._isFlaggable) {
            if (typeof key === "string") {
                return this._getByString(key);
            } else if (typeof key === "number") {
                return this._getByNum(key);
            }
        }
        return null;
    }

    public getDefaultValue(): EnumItem {
        return this.enumItems[0];
    }

    public toString(): string {
        return this.enumItems.join(" , ");
    }

    #getItem(key: string | number): EnumItem | undefined {
        return this.#items.get(String(key));
    }

    /**
     * Registers an item, and exposes it as a property (e.g. `myEnum.SomeName`, `myEnum[1]`).
     * A name that the class already uses is not exposed: it is only available through get().
     */
    #setItem(key: string | number, item: EnumItem): void {
        this.#items.set(String(key), item);

        const isClassMember = Object.hasOwn(this, key) ? !(Reflect.get(this, key) instanceof EnumItem) : key in this;
        if (!isClassMember) {
            Object.defineProperty(this, key, { value: item, configurable: true, enumerable: true, writable: true });
        }
    }

    private _getByString(key: string): EnumItem | null {
        const parts = key.split(" | ");

        let val = 0;
        for (const part of parts) {
            const item = this.#getItem(part);
            if (undefined === item) {
                return null;
            }
            val |= item.value;
        }
        const kv = new EnumItem(key, val);

        // add in cache for later
        if (this.#getItem(val) === undefined) {
            this.#setItem(val, kv);
        }
        if (this.#getItem(key) === undefined) {
            this.#setItem(key, kv);
        }
        return kv;
    }

    private _getByNum(key: number): EnumItem | null {
        if (key === 0) {
            return null;
        }
        let name: string | undefined;
        let c = 1;
        for (let _i = 0; c < key; _i++) {
            if ((c & key) === c) {
                const item = this.#getItem(c);
                if (undefined === item) {
                    return null;
                }
                if (name) {
                    name = `${name} | ${item.key}`;
                } else {
                    name = item.key;
                }
            }
            c *= 2;
        }
        if (name === undefined) {
            throw new Error(`internal error: no matching flag found for key ${key}`);
        }
        const kv = new EnumItem(name, key);
        // add in cache for later
        this.#setItem(name, kv);
        this.#setItem(key, kv);
        return kv;
    }
}
