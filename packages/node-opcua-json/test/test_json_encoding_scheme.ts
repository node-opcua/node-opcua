// OPC 10000-14 v1.05 Table 112: the FieldEncoding1 / FieldEncoding2 bits of the
// JsonDataSetMessageContentMask select the JSON encoding of the DataSetMessage fields.

import { JsonDataSetMessageContentMask } from "node-opcua-types";
import should from "should";

import {
    JsonDataSetMessageContentMaskToJsonEncodingScheme,
    JsonEncoderMode104,
    JsonEncoderMode105,
    JsonEncodingScheme,
    JsonEncodingSchemeToJsonDataSetMessageContentMask,
    makeDataValueEncodingEnum,
    toJsonEncodingScheme
} from "../source/index.js";

const { FieldEncoding1, FieldEncoding2 } = JsonDataSetMessageContentMask;

describe("JSON encoding scheme", () => {
    it("toJsonEncodingScheme maps the 1.04 and 1.05 modes", () => {
        should(toJsonEncodingScheme(JsonEncoderMode104.Reversible)).eql(JsonEncodingScheme.DeprecatedReversible);
        should(toJsonEncodingScheme(JsonEncoderMode104.NonReversible)).eql(JsonEncodingScheme.DeprecatedNonReversible);
        should(toJsonEncodingScheme(JsonEncoderMode105.Verbose)).eql(JsonEncodingScheme.Verbose);
        should(toJsonEncodingScheme(JsonEncoderMode105.Compact)).eql(JsonEncodingScheme.Compact);
    });

    it("toJsonEncodingScheme rejects an unknown mode", () => {
        should(() => toJsonEncodingScheme(42 as JsonEncoderMode105)).throw(/Invalid JsonEncoderMode/);
    });

    it("makeDataValueEncodingEnum follows Part 14 Table 112", () => {
        should(makeDataValueEncodingEnum(false, true)).eql(JsonEncodingScheme.Verbose);
        should(makeDataValueEncodingEnum(true, true)).eql(JsonEncodingScheme.Compact);
        should(makeDataValueEncodingEnum(false, false)).eql(JsonEncodingScheme.DeprecatedNonReversible);
        should(makeDataValueEncodingEnum(true, false)).eql(JsonEncodingScheme.DeprecatedReversible);
    });

    it("reads the scheme from the FieldEncoding bits and ignores the other bits", () => {
        const other = JsonDataSetMessageContentMask.Timestamp | JsonDataSetMessageContentMask.Status;
        should(JsonDataSetMessageContentMaskToJsonEncodingScheme(other | FieldEncoding2)).eql(JsonEncodingScheme.Verbose);
        should(JsonDataSetMessageContentMaskToJsonEncodingScheme(other | FieldEncoding1 | FieldEncoding2)).eql(
            JsonEncodingScheme.Compact
        );
        should(JsonDataSetMessageContentMaskToJsonEncodingScheme(other)).eql(JsonEncodingScheme.DeprecatedNonReversible);
        should(JsonDataSetMessageContentMaskToJsonEncodingScheme(other | FieldEncoding1)).eql(
            JsonEncodingScheme.DeprecatedReversible
        );
    });

    it("writes the FieldEncoding bits of each scheme and reads them back", () => {
        should(JsonEncodingSchemeToJsonDataSetMessageContentMask(JsonEncodingScheme.Verbose)).eql(FieldEncoding2);
        should(JsonEncodingSchemeToJsonDataSetMessageContentMask(JsonEncodingScheme.Compact)).eql(FieldEncoding1 | FieldEncoding2);
        should(JsonEncodingSchemeToJsonDataSetMessageContentMask(JsonEncodingScheme.DeprecatedReversible)).eql(FieldEncoding1);
        should(JsonEncodingSchemeToJsonDataSetMessageContentMask(JsonEncodingScheme.DeprecatedNonReversible)).eql(0);

        for (const scheme of [
            JsonEncodingScheme.Verbose,
            JsonEncodingScheme.Compact,
            JsonEncodingScheme.DeprecatedReversible,
            JsonEncodingScheme.DeprecatedNonReversible
        ]) {
            const mask = JsonEncodingSchemeToJsonDataSetMessageContentMask(scheme);
            should(JsonDataSetMessageContentMaskToJsonEncodingScheme(mask)).eql(scheme);
        }
    });

    it("JsonEncodingSchemeToJsonDataSetMessageContentMask rejects an unknown scheme", () => {
        should(() => JsonEncodingSchemeToJsonDataSetMessageContentMask(42 as JsonEncodingScheme)).throw(
            /Invalid JsonEncodingScheme/
        );
    });
});
