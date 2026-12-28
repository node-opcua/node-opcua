/**
 * @module node-opcua-data-model
 */
import type { BinaryStream, OutputBinaryStream } from "node-opcua-binary-stream";
import { _make_flag } from "./_make_flag.js";

export enum AccessLevelFlag {
    CurrentRead = 0x01, // bit 0 : Indicate if the current value is readable (0 means not readable, 1 means readable).
    CurrentWrite = 0x02, // bit 1 : Indicate if the current value is writable (0 means not writable, 1 means writable).
    HistoryRead = 0x04, // bit 2 : Indicates if the history of the value is readable (0 means not readable, 1 means readable).
    HistoryWrite = 0x08, // bit 3 : Indicates if the history of the value is writable (0 means not writable, 1 means writable).
    SemanticChange = 0x10, // bit 4 : Indicates if the Variable used as Property generates SemanticChangeEvents
    StatusWrite = 0x20, // bit 5 : Indicates if the current StatusCode of the value is writable (0 means not writable, 1 means writable).
    TimestampWrite = 0x40, // bit 6 : Indicates if the current SourceTimestamp of the value is writable (0 means not writable, 1 means writable).
    // reserved bit 7
    // OPC 10000-3 Table 40 (section 8.57) and Opc.Ua.Types.bsd define None as 0. It was
    // 0x800, used as an "empty intersection" marker by adjustUserAccessLevel: every
    // consumer (the bit tests, the derivation, the wire byte via
    // convertAccessLevelFlagToByte) treated 0x800 and 0 alike, so syncing the value
    // changes no enforcement outcome.
    NONE = 0, // Deprecated
    // biome-ignore lint/suspicious/noDuplicateEnumValues: NONE is a deprecated alias for None, kept for backward compatibility
    None = 0
}
export type AccessLevelFlagString =
    | "CurrentRead"
    | "CurrentWrite"
    | "HistoryRead"
    | "HistoryWrite"
    | "StatusWrite"
    /* | "SemanticChange"  */
    | "TimestampWrite";

export function convertAccessLevelFlagToByte(accessLevel: AccessLevelFlag): number {
    return accessLevel & 0x7f;
}
// @example
//      makeAccessLevelFlag("CurrentRead | CurrentWrite").should.eql(0x03);
export function makeAccessLevelFlag(str: string | number | null): AccessLevelFlag {
    return _make_flag(str, AccessLevelFlag.None, AccessLevelFlag) as AccessLevelFlag;
}

export const coerceAccessLevelFlag = makeAccessLevelFlag;

export function randomAccessLevel(): AccessLevelFlag {
    return AccessLevelFlag.CurrentRead;
}
export function _accessLevelFlagToString(accessLevelFlag: number): string[] {
    const retVal = [];
    if (accessLevelFlag & AccessLevelFlag.CurrentRead) {
        retVal.push("CurrentRead");
    }
    if (accessLevelFlag & AccessLevelFlag.CurrentWrite) {
        retVal.push("CurrentWrite");
    }
    if (accessLevelFlag & AccessLevelFlag.StatusWrite) {
        retVal.push("StatusWrite");
    }
    if (accessLevelFlag & AccessLevelFlag.TimestampWrite) {
        retVal.push("TimestampWrite");
    }
    if (accessLevelFlag & AccessLevelFlag.HistoryRead) {
        retVal.push("HistoryRead");
    }
    if (accessLevelFlag & AccessLevelFlag.HistoryWrite) {
        retVal.push("HistoryWrite");
    }
    if (accessLevelFlag & AccessLevelFlag.SemanticChange) {
        retVal.push("SemanticChange");
    }
    return retVal;
}
export function accessLevelFlagToString(accessLevelFlag: AccessLevelFlag): string {
    const retVal = _accessLevelFlagToString(accessLevelFlag);
    if (retVal.length === 0) {
        retVal.push("None");
    }
    return retVal.join(" | ");
}
export function decodeAccessLevelFlag(stream: BinaryStream): AccessLevelFlag {
    const code = stream.readUInt8();
    return code;
}
export function encodeAccessLevelFlag(value: AccessLevelFlag, stream: OutputBinaryStream): void {
    stream.writeUInt8(value & 0xff);
}

// registerBasicType({
//     name: "AccessLevelFlag",
//     subType: "Byte",
//     defaultValue: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
//     coerce: makeAccessLevelFlag,
//     decode: decodeAccessLevelFlag,
//     encode: encodeAccessLevelFlag,
//     random: randomAccessLevel
// });
