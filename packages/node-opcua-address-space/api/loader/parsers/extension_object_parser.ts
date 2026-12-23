import assert from "node:assert";
import type { IAddressSpace } from "node-opcua-address-space-base";
import { coerceInt64 } from "node-opcua-basic-types";
import { Range } from "node-opcua-data-access";
import { coerceLocalizedText, coerceLocalizedTextStrict, LocalizedText, type LocalizedTextOptions } from "node-opcua-data-model";
import { make_debugLog, make_warningLog } from "node-opcua-debug";
import { ExtensionObject } from "node-opcua-extension-object";
import { NodeId, resolveNodeId } from "node-opcua-nodeid";
import { Argument, EnumValueType, EUInformation, type EUInformationOptions } from "node-opcua-types";
import {
    InternalFragmentClonerReaderState,
    type IReaderState,
    type ParserLike,
    type ReaderStateParserLike,
    type Xml2Json,
    type XmlAttributes
} from "node-opcua-xml2json";
import { decodeXmlExtensionObject } from "../decode_xml_extension_object.js";
import { XmlExtensionObjectFragment } from "../nodeset_record.js";
import { localizedText_parser } from "./localized_text_parser.js";

const debugLog = make_debugLog("ExtensionObjectParser");
const errorLog = make_debugLog("ExtensionObjectParser");
const warningLog = make_warningLog("ExtensionObjectParser");
const doDebug = false;
export type Task = (addressSpace: IAddressSpace) => Promise<void>;

// #region Argument parser
type ArgumentParser = ParserLike & { argument: Argument };
type ArgumentParserL2 = { parent: ArgumentParser } & { text: string };
type ArgumentParserL2L = { parent: ArgumentParser } & { localizedText: LocalizedTextOptions };
type ArgumentParserL3 = { parent: ArgumentParserL2 } & { text: string };

const makeArgumentParser = (_translateNodeId: (nodeId: string) => NodeId) => ({
    Argument: {
        init(this: ArgumentParser) {
            this.argument = new Argument({});
        },
        parser: {
            Name: {
                finish(this: ArgumentParserL2) {
                    this.parent.argument.name = this.text.trim();
                }
            },

            DataType: {
                parser: {
                    Identifier: {
                        finish(this: ArgumentParserL3) {
                            this.parent.parent.argument.dataType = _translateNodeId(resolveNodeId(this.text.trim()).toString());
                        }
                    }
                }
            },
            ValueRank: {
                finish(this: ArgumentParserL2) {
                    this.parent.argument.valueRank = parseInt(this.text.trim(), 10);
                }
            },

            ArrayDimensions: {
                finish(this: ArgumentParserL2) {
                    // xx  this.parent.argument.arrayDimensions =[];
                }
            },
            Description: {
                ...localizedText_parser.LocalizedText,
                finish(this: ArgumentParserL2L) {
                    this.parent.argument.description = coerceLocalizedTextStrict({ ...this.localizedText });
                }
            }
        },
        finish(this: ArgumentParser) {
            // xx this.argument = new Argument(this.argument);
        }
    }
});
// #endregion

// #region Range parser
type RangeParser = ParserLike & { range: Range };
type RangeParserL2 = ParserLike & { parent: RangeParser; text: string };

const Range_parser = {
    Range: {
        init(this: RangeParser) {
            this.range = new Range({});
        },
        parser: {
            Low: {
                finish(this: RangeParserL2) {
                    this.parent.range.low = parseFloat(this.text);
                }
            },

            High: {
                finish(this: RangeParserL2) {
                    this.parent.range.high = parseFloat(this.text);
                }
            }
        }
    }
};
//#endregion

// #region EUInformation parser

type EUInformationParser = ReaderStateParserLike & {
    euInformation: EUInformationOptions;
    parser: ParserLike;
};
type EUInformationParserLevel2 = { parent: EUInformationParser } & { text: string };
type EUInformationParserLevel2L = { parent: EUInformationParser } & { localizedText: LocalizedTextOptions };

const EUInformation_parser: ParserLike = {
    EUInformation: <EUInformationParser>(<unknown>{
        init(this: EUInformationParser, _name: string, _attrs: XmlAttributes, _parent: IReaderState, _engine: Xml2Json) {
            this.euInformation = new EUInformation({});
        },
        parser: {
            NamespaceUri: {
                finish(this: EUInformationParserLevel2) {
                    this.parent.euInformation.namespaceUri = this.text;
                }
            },
            UnitId: {
                finish(this: EUInformationParserLevel2) {
                    this.parent.euInformation.unitId = parseInt(this.text, 10);
                }
            },

            DisplayName: {
                ...localizedText_parser.LocalizedText,
                finish(this: EUInformationParserLevel2L) {
                    this.parent.euInformation.displayName = coerceLocalizedText({ ...this.localizedText });
                }
            },

            Description: {
                ...localizedText_parser.LocalizedText,
                finish(this: EUInformationParserLevel2L) {
                    this.parent.euInformation.description = coerceLocalizedText({ ...this.localizedText });
                }
            }
        },
        finish(this: EUInformationParser) {
            this.euInformation = new EUInformation(this.euInformation);
        }
    })
};
// #endregion

// #region EnumValueType parser
type EnumValueParser = ReaderStateParserLike & {
    enumValueType: EnumValueType;
    parser: {
        Value: ReaderStateParserLike;
        DisplayName: ReaderStateParserLike;
        Description: ReaderStateParserLike;
    };
};
type EnumValueParserL2 = ReaderStateParserLike & { parent: EnumValueParser } & { text: string };
type EnumValueParserL2L = { parent: EnumValueParser } & { localizedText: LocalizedTextOptions };

const enumValueType_parser = {
    EnumValueType: {
        init(this: EnumValueParser) {
            this.enumValueType = new EnumValueType({
                description: undefined,
                displayName: undefined,
                value: coerceInt64(-1)
            });
        },
        parser: {
            Value: {
                // note: Value may be missing, in this case value shall be set to -1(64)
                finish(this: EnumValueParserL2) {
                    // Low part
                    this.parent.enumValueType.value = coerceInt64(this.text || "-1");
                }
            },

            DisplayName: {
                ...localizedText_parser.LocalizedText,
                finish(this: EnumValueParserL2L) {
                    this.parent.enumValueType.displayName = new LocalizedText({ ...this.localizedText });
                }
            },

            Description: {
                ...localizedText_parser.LocalizedText,
                finish(this: EnumValueParserL2L) {
                    this.parent.enumValueType.description = new LocalizedText({ ...this.localizedText });
                }
            }
        },
        finish(this: EnumValueParser) {
            this.enumValueType = new EnumValueType(this.enumValueType);
        }
    }
};
// #endregion

export interface ExtensionObjectTypeIdParser {
    parent: ExtensionObjectParser;
}

export interface ExtensionObjectTypeIdIdentifierParser {
    text: string;
    parent: ExtensionObjectTypeIdParser;
}

type ExtensionObjectParser = ReaderStateParserLike & {
    typeDefinitionId: NodeId;
    value: ExtensionObject | XmlExtensionObjectFragment | undefined;
};
export interface ExtensionObjectBodyParser {
    parent: ExtensionObjectParser;
    _cloneFragment?: InternalFragmentClonerReaderState;
    engine: Xml2Json;
    parser: {
        Argument: ArgumentParser;
        EUInformation: EUInformationParser;
        EnumValueType: EnumValueParser;
        Range: RangeParser;
    };
}

// "Default XML" encoding id of the structures decoded on the spot, and where their parser leaves them
const decodedOnTheSpot: Record<string, (body: ExtensionObjectBodyParser["parser"]) => ExtensionObject | undefined> = {
    "ns=0;i=7616": (body) => body.EnumValueType.enumValueType,
    "ns=0;i=297": (body) => body.Argument.argument,
    "ns=0;i=888": (body) => body.EUInformation.euInformation as EUInformation,
    "ns=0;i=885": (body) => body.Range.range
};

/**
 * the reader of an <ExtensionObject>. Its state's `value` ends up holding the structure when it is
 * one of the four decoded on the spot, its XML when it is any other, undefined when it has no body.
 */
export function makeExtensionObjectReader(translateNodeId: (nodeId: string) => NodeId): ReaderStateParserLike {
    return {
        init(this: ExtensionObjectParser) {
            this.typeDefinitionId = NodeId.nullNodeId;
            this.value = undefined;
        },
        parser: {
            TypeId: {
                parser: {
                    Identifier: {
                        finish(this: ExtensionObjectTypeIdIdentifierParser) {
                            const typeDefinitionId = this.text.trim();
                            this.parent.parent.typeDefinitionId = translateNodeId(typeDefinitionId);
                        }
                    }
                }
            },
            Body: {
                init(this: ExtensionObjectBodyParser) {
                    this._cloneFragment = undefined;
                },
                parser: {
                    Argument: makeArgumentParser(translateNodeId).Argument,
                    EUInformation: EUInformation_parser.EUInformation,
                    EnumValueType: enumValueType_parser.EnumValueType,
                    Range: Range_parser.Range
                },
                startElement(this: ExtensionObjectBodyParser, elementName: string, attrs: XmlAttributes) {
                    if (!Object.hasOwn(this.parser, elementName)) {
                        // treat it as a opaque XML bloc for the time being
                        // until we find the definition of this object, so we know how to interpret the fields
                        this._cloneFragment = new InternalFragmentClonerReaderState();
                        this.engine?._promote(this._cloneFragment, this.engine?.currentLevel, elementName, attrs);
                    }
                },
                finish(this: ExtensionObjectBodyParser) {
                    // typeDefinitionId is also the "Default XML" encoding nodeId !
                    const typeDefinitionId = this.parent.typeDefinitionId;
                    const decoded = decodedOnTheSpot[typeDefinitionId.toString()];
                    if (decoded) {
                        const extensionObject = decoded(this.parser);
                        if (extensionObject instanceof ExtensionObject) {
                            this.parent.value = extensionObject;
                        } else {
                            warningLog(`the body of an extension object is not the one of ${typeDefinitionId.toString()}`);
                        }
                        return;
                    }
                    /* c8 ignore start */
                    if (!this._cloneFragment) {
                        // the XML file is probably not exposing standard UA extension object correctly.
                        // this has been seen in some generated xml files using the dataType nodeId instead of the default encoding
                        // nodeid
                        /* c8 ignore next */
                        doDebug &&
                            errorLog(
                                "[NODE-OPCUA-E12] standard OPCUA Extension object from (namespace=0) has a invalid TypeId",
                                typeDefinitionId.toString()
                            );
                        return;
                    }
                    /* c8 ignore stop */
                    const bodyXML = this._cloneFragment.value;
                    this._cloneFragment = undefined;
                    if (typeDefinitionId.isEmpty()) {
                        /* c8 ignore next */
                        doDebug && debugLog(`xmlEncodingNodeId is empty for ${typeDefinitionId.toString()}`);
                        return;
                    }
                    this.parent.value = new XmlExtensionObjectFragment(typeDefinitionId, bodyXML ?? "");
                }
            }
        }
    };
}

export function createXMLExtensionObjectDecodingTask(
    translateNodeId: (nodeId: string) => NodeId,
    xmlEncodingNodeId: NodeId,
    bodyXML: string,
    withDecoded: (extensionObject: ExtensionObject) => void
) {
    const capturedXmlBody = bodyXML;

    const task = async (addressSpace2: IAddressSpace) => {
        const extensionObject: ExtensionObject | null = decodeXmlExtensionObject(
            addressSpace2,
            xmlEncodingNodeId,
            capturedXmlBody,
            translateNodeId
        );
        if (!extensionObject) {
            throw new Error("decodeXmlExtensionObject returned null");
        }
        withDecoded(extensionObject);
    };
    return task;
}
