import { AttributeIds } from "node-opcua-data-model";
import { NodeId, resolveNodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import {
    ContentFilter,
    type ContentFilterElementOptions,
    ElementOperand,
    EventFilter,
    FilterOperator,
    LiteralOperand,
    SimpleAttributeOperand
} from "node-opcua-types";
import { DataType, Variant, VariantArrayType, type VariantOptionsT } from "node-opcua-variant";
import should from "should";

import { checkFilter, extractEventFieldsBase, ofType, validateContentFilter } from "../dist/index.js";
import { alarmNode, FilterContextMock, variableWithAlarm } from "./filter_context_mock.js";

// https://reference.opcfoundation.org/v105/Core/docs/Part4/7.7.3/

describe("Testing extract EventField", function (this: Mocha.Suite) {
    const filterContext = new FilterContextMock();

    function setSeverity(variant: VariantOptionsT<number, DataType.UInt16>) {
        filterContext.setValue("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode.Severity", variant);
    }
    function setEnabledState(value: boolean) {
        filterContext.setValue("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode.EnabledState.Id", {
            dataType: DataType.Boolean,
            value
        });
    }
    function setAckedState(value: boolean) {
        filterContext.setValue("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode.AckedState.Id", {
            dataType: DataType.Boolean,
            value
        });
    }

    it("EV01- EventFilter", () => {
        const eventFilter = new EventFilter({
            selectClauses: [
                {
                    attributeId: AttributeIds.Value,
                    browsePath: ["Changes"],
                    typeDefinitionId: resolveNodeId("BaseEventType")
                },
                {
                    attributeId: AttributeIds.Value,
                    browsePath: ["EventType"],
                    typeDefinitionId: resolveNodeId("BaseEventType")
                },
                {
                    attributeId: AttributeIds.Value,
                    browsePath: ["SourceNode"],
                    typeDefinitionId: resolveNodeId("BaseEventType")
                }
            ],
            whereClause: new ContentFilter({
                elements: [ofType("BaseModelChangeEventType")]
            })
        });

        filterContext.eventSource = filterContext.findNodeByName("EventQueueOverflowEventType");

        filterContext.setValue(
            "EventQueueOverflowEventType.SourceNode",
            new Variant({ dataType: DataType.NodeId, value: resolveNodeId("EventQueueOverflowEventType") })
        );

        const result = extractEventFieldsBase(filterContext, eventFilter.selectClauses || []);

        result[0].dataType.should.eql(DataType.Null);
        result[1].dataType.should.eql(DataType.NodeId);
        result[2].dataType.should.eql(DataType.NodeId);

        result[1].value.toString().should.eql(resolveNodeId("EventQueueOverflowEventType").toString());
        result[2].value.toString().should.eql(resolveNodeId("EventQueueOverflowEventType").toString());
    });
    it("EV01b ", () => {
        const selectClauses = [
            new SimpleAttributeOperand({
                attributeId: AttributeIds.Value,
                browsePath: ["EventType"]
            })
        ];
        const result = extractEventFieldsBase(filterContext, selectClauses);

        result[0].dataType.should.eql(DataType.NodeId);
        result[0].value.toString().should.eql(resolveNodeId("EventQueueOverflowEventType").toString());
    });

    it("EV02- check Where Clause OfType", () => {
        const contentFilter = new ContentFilter({ elements: [ofType("SystemEventType")] });
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");
        checkFilter(filterContext, contentFilter).should.eql(true);
        filterContext.eventSource = filterContext.findNodeByName("SystemEventType");
        checkFilter(filterContext, contentFilter).should.eql(true);
        filterContext.eventSource = filterContext.findNodeByName("EventQueueOverflowEventType");
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV03- check Where Clause InList OfType", () => {
        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.InList,

                    filterOperands /* ExtensionObject  [] */: [
                        new SimpleAttributeOperand({
                            attributeId: AttributeIds.Value,
                            browsePath: ["EventType"],
                            typeDefinitionId: resolveNodeId("BaseEventType")
                        }),
                        new LiteralOperand({
                            value: new Variant({
                                dataType: DataType.NodeId,
                                value: resolveNodeId("AuditCertificateExpiredEventType")
                            })
                        }),
                        new LiteralOperand({
                            value: new Variant({
                                dataType: DataType.NodeId,
                                value: resolveNodeId("AuditHistoryDeleteEventType")
                            })
                        })
                    ]
                }
            ]
        });
        filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.AuditCertificateExpiredEvent");
        checkFilter(filterContext, contentFilter).should.eql(true);
        filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.AuditHistoryDeleteEvent");
        checkFilter(filterContext, contentFilter).should.eql(true);
        filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.DeviceFailureEvent");
        checkFilter(filterContext, contentFilter).should.eql(false);
        filterContext.eventSource = filterContext.findNodeByName("SystemEventType");
        checkFilter(filterContext, contentFilter).should.eql(false);
        filterContext.eventSource = filterContext.findNodeByName("EventQueueOverflowEventType");
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV04- check WhereClause with Not Operand #810", () => {
        const contentFilter = new ContentFilter({
            elements: [
                {
                    /*0*/ filterOperator /* FilterOperator      */: FilterOperator.Not,
                    filterOperands /* ExtensionObject  [] */: [
                        new ElementOperand({
                            index /* UInt32*/: 1
                        })
                    ]
                },
                ofType("GeneralModelChangeEventType") // (ns = 0; i=2133))
            ]
        });
        filterContext.eventSource = filterContext.findNodeByName("AuditCertificateExpiredEventType");
        checkFilter(filterContext, contentFilter).should.eql(true);
        filterContext.eventSource = filterContext.findNodeByName("GeneralModelChangeEventType");
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    [
        //                          2 , 10 , 100  compare to 10
        { op: FilterOperator.LessThan, result: [true, false, false] },
        { op: FilterOperator.LessThanOrEqual, result: [true, true, false] },
        { op: FilterOperator.GreaterThan, result: [false, false, true] },
        { op: FilterOperator.GreaterThanOrEqual, result: [false, true, true] },
        { op: FilterOperator.Equals, result: [false, true, false] }
    ].forEach(({ op, result }) => {
        it(`EV05-${op} - check checkFilter with ${FilterOperator[op]} operand`, () => {
            filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode");

            const contentFilter = new ContentFilter({
                elements: [
                    {
                        filterOperator: op,
                        filterOperands: [
                            new SimpleAttributeOperand({
                                attributeId: AttributeIds.Value,
                                browsePath: ["Severity"]
                            }),
                            new LiteralOperand({
                                value: new Variant({
                                    dataType: DataType.Double,
                                    value: 10.0
                                })
                            })
                        ]
                    }
                ]
            });
            setSeverity({ dataType: DataType.UInt16, value: 2.0 });
            checkFilter(filterContext, contentFilter).should.eql(result[0]);
            setSeverity({ dataType: DataType.UInt16, value: 10.0 });
            checkFilter(filterContext, contentFilter).should.eql(result[1]);
            setSeverity({ dataType: DataType.UInt16, value: 100.0 });
            checkFilter(filterContext, contentFilter).should.eql(result[2]);
        });
    });

    it("EV06 - checkFilter with Or operand", () => {
        filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode");

        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.Or,
                    filterOperands: [
                        new ElementOperand({
                            index /* UInt32*/: 1
                        }),
                        new ElementOperand({
                            index /* UInt32*/: 2
                        })
                    ]
                },
                {
                    filterOperator: FilterOperator.GreaterThanOrEqual,
                    filterOperands: [
                        new SimpleAttributeOperand({
                            attributeId: AttributeIds.Value,
                            browsePath: ["Severity"]
                        }),
                        new LiteralOperand({
                            value: new Variant({
                                dataType: DataType.Double,
                                value: 10.0
                            })
                        })
                    ]
                },
                {
                    filterOperator: FilterOperator.LessThanOrEqual,
                    filterOperands: [
                        new SimpleAttributeOperand({
                            attributeId: AttributeIds.Value,
                            browsePath: ["Severity"]
                        }),
                        new LiteralOperand({
                            value: new Variant({
                                dataType: DataType.Double,
                                value: 5.0
                            })
                        })
                    ]
                }
            ]
        });
        setSeverity({ dataType: DataType.UInt16, value: 4.0 });
        checkFilter(filterContext, contentFilter).should.eql(true);
        setSeverity({ dataType: DataType.UInt16, value: 5.0 });
        checkFilter(filterContext, contentFilter).should.eql(true);
        setSeverity({ dataType: DataType.UInt16, value: 6.0 });
        checkFilter(filterContext, contentFilter).should.eql(false);
        setSeverity({ dataType: DataType.UInt16, value: 9.0 });
        checkFilter(filterContext, contentFilter).should.eql(false);
        setSeverity({ dataType: DataType.UInt16, value: 10.0 });
        checkFilter(filterContext, contentFilter).should.eql(true);
        setSeverity({ dataType: DataType.UInt16, value: 11.0 });
        checkFilter(filterContext, contentFilter).should.eql(true);
    });

    it("EV07 - checkFilter with Between operand", () => {
        filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode");

        const whereClause = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.Between,
                    filterOperands: [
                        new SimpleAttributeOperand({
                            attributeId: AttributeIds.Value,
                            browsePath: ["Severity"]
                        }),
                        new LiteralOperand({
                            value: new Variant({
                                dataType: DataType.Double,
                                value: 5.0
                            })
                        }),
                        new LiteralOperand({
                            value: new Variant({
                                dataType: DataType.Double,
                                value: 10.0
                            })
                        })
                    ]
                }
            ]
        });
        setSeverity({ dataType: DataType.UInt16, value: 4.0 });
        checkFilter(filterContext, whereClause).should.eql(false);
        setSeverity({ dataType: DataType.UInt16, value: 5.0 });
        checkFilter(filterContext, whereClause).should.eql(true);
        setSeverity({ dataType: DataType.UInt16, value: 6.0 });
        checkFilter(filterContext, whereClause).should.eql(true);
        setSeverity({ dataType: DataType.UInt16, value: 9.0 });
        checkFilter(filterContext, whereClause).should.eql(true);
        setSeverity({ dataType: DataType.UInt16, value: 10.0 });
        checkFilter(filterContext, whereClause).should.eql(true);
        setSeverity({ dataType: DataType.UInt16, value: 11.0 });
        checkFilter(filterContext, whereClause).should.eql(false);
    });

    it("EV08 - checkFilter with And operand", () => {
        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.And,
                    filterOperands: [
                        new SimpleAttributeOperand({
                            attributeId: AttributeIds.Value,
                            browsePath: ["EnabledState", "Id"]
                        }),
                        new SimpleAttributeOperand({
                            attributeId: AttributeIds.Value,
                            browsePath: ["AckedState", "Id"]
                        })
                    ]
                }
            ]
        });
        setEnabledState(true);
        setAckedState(true);

        checkFilter(filterContext, contentFilter).should.eql(true);
        setEnabledState(false);
        setAckedState(true);
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV09 - checkFilter with a Like operator that has no operand", () => {
        filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode");

        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.Like,
                    filterOperands: []
                }
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });
    it("EV10 - checkFilter empty", () => {
        const contentFilter = new ContentFilter({
            elements: null
        });
        checkFilter(filterContext, contentFilter).should.eql(true);
    });

    it("EV11 - checkFilter OfType with Variable", () => {
        const contentFilter = new ContentFilter({
            elements: [ofType("BaseVariableType")]
        });

        const contentFilter2 = new ContentFilter({
            elements: [ofType("BaseObjectType")]
        });

        filterContext.eventSource = variableWithAlarm;
        checkFilter(filterContext, contentFilter).should.eql(true);
        checkFilter(filterContext, contentFilter2).should.eql(false);
    });

    it("EV12 - checkFilter OfType with Object", () => {
        const contentFilter = new ContentFilter({
            elements: [ofType("BaseVariableType")]
        });

        const contentFilter2 = new ContentFilter({
            elements: [ofType("BaseObjectType")]
        });

        filterContext.eventSource = alarmNode;
        checkFilter(filterContext, contentFilter).should.eql(false);
        checkFilter(filterContext, contentFilter2).should.eql(true);
    });

    it("EV13 - checkFilter OfType with DataType", () => {
        const contentFilter = new ContentFilter({
            elements: [ofType("Number")]
        });

        const contentFilter2 = new ContentFilter({
            elements: [ofType("String")]
        });

        const contentFilter3 = new ContentFilter({
            elements: [ofType("BaseObjectType")]
        });

        filterContext.eventSource = filterContext.findNodeByName("UInt16")!;

        checkFilter(filterContext, contentFilter).should.eql(true);
        checkFilter(filterContext, contentFilter2).should.eql(false);
        checkFilter(filterContext, contentFilter3).should.eql(false);
    });

    it("EV14 - checkFilter OfType with ReferenceType", () => {
        const contentFilter = new ContentFilter({
            elements: [ofType("HasChild")]
        });

        const contentFilter2 = new ContentFilter({
            elements: [ofType("HasSubtype")]
        });

        const contentFilter3 = new ContentFilter({
            elements: [ofType("BaseObjectType")]
        });
        filterContext.eventSource = filterContext.findNodeByName("HasComponent")!;
        checkFilter(filterContext, contentFilter).should.eql(true);
        checkFilter(filterContext, contentFilter2).should.eql(false);
        checkFilter(filterContext, contentFilter3).should.eql(false);
    });

    it("EV15 - checkFilter OfType with ObjectType   ", () => {
        const contentFilter = new ContentFilter({
            elements: [ofType("NetworkAddressType")]
        });

        const contentFilter2 = new ContentFilter({
            elements: [ofType("OrderedListType")]
        });

        const contentFilter3 = new ContentFilter({
            elements: [ofType("BaseVariableType")]
        });
        filterContext.eventSource = filterContext.findNodeByName("NetworkAddressType")!;

        checkFilter(filterContext, contentFilter).should.eql(true);
        checkFilter(filterContext, contentFilter2).should.eql(false);
        checkFilter(filterContext, contentFilter3).should.eql(false);
    });

    it("EV16 - checkFilter OfType with VariableType   ", () => {
        const contentFilter = new ContentFilter({
            elements: [ofType("DataItemType")]
        });

        const contentFilter2 = new ContentFilter({
            elements: [ofType("PropertyType")]
        });

        const contentFilter3 = new ContentFilter({
            elements: [ofType("BaseObjectType")]
        });
        filterContext.eventSource = filterContext.findNodeByName("CubeItemType")!;
        checkFilter(filterContext, contentFilter).should.eql(true);
        checkFilter(filterContext, contentFilter2).should.eql(false);
        checkFilter(filterContext, contentFilter3).should.eql(false);
    });

    it("EV17 - checkFilter OfType with VariableType - no Root   ", () => {
        const contentFilter = new ContentFilter({
            elements: [ofType("DataItemType")]
        });
        filterContext.eventSource = NodeId.nullNodeId;
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV18 - checkFilter OfType with VariableType - root is Method ( no sense !)   ", () => {
        const contentFilter = new ContentFilter({
            elements: [ofType("DataItemType")]
        });
        filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.GetMonitoredItems")!;
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    // see https://reference.opcfoundation.org/v105/Core/docs/Part4/7.4.4/ (ElementOperand)
    // ElementOperand references between ContentFilterElements must form an acyclic, in-bounds graph;
    // self-referential, cyclic or out-of-bounds references are rejected (an acyclic graph is accepted
    // even when references are not strictly forward-ordered).
    it("EV19 - checkFilter rejects a self-referential whereClause", () => {
        filterContext.eventSource = filterContext.findNodeByName("GeneralModelChangeEventType");

        // element 0 : Not(ElementOperand(index = 0))  -> references itself
        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.Not,
                    filterOperands: [new ElementOperand({ index: 0 })]
                }
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV20 - checkFilter rejects a cyclic whereClause (0 -> 1 -> 0)", () => {
        filterContext.eventSource = filterContext.findNodeByName("GeneralModelChangeEventType");

        // element 0 : Not(ElementOperand(index = 1))
        // element 1 : Not(ElementOperand(index = 0))  -> closes the cycle
        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.Not,
                    filterOperands: [new ElementOperand({ index: 1 })]
                },
                {
                    filterOperator: FilterOperator.Not,
                    filterOperands: [new ElementOperand({ index: 0 })]
                }
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV21 - checkFilter rejects an out-of-bounds ElementOperand reference", () => {
        // DeviceFailureEventType is NOT a subtype of AuditEventType, so element #1 resolves to false.
        // An out-of-bounds reference (index 99) must NOT be silently treated as `true`: without the
        // guard, `elements[99]` is undefined, checkFilterAtIndex returns true, and the Or would
        // spuriously evaluate to true. The guard rejects the whole filter instead.
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");

        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.Or,
                    filterOperands: [new ElementOperand({ index: 1 }), new ElementOperand({ index: 99 })]
                },
                ofType("AuditEventType")
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV22 - checkFilter rejects a negative ElementOperand index", () => {
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");

        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.Or,
                    filterOperands: [new ElementOperand({ index: 1 }), new ElementOperand({ index: -1 })]
                },
                ofType("AuditEventType")
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV23 - checkFilter rejects a longer cycle (0 -> 1 -> 2 -> 0)", () => {
        filterContext.eventSource = filterContext.findNodeByName("GeneralModelChangeEventType");

        const contentFilter = new ContentFilter({
            elements: [
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 1 })] },
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 2 })] },
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 0 })] } // closes cycle
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV24 - checkFilter rejects a cycle introduced through a binary operator (And)", () => {
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");

        // element 0 : And(ElementOperand(1), ElementOperand(2))
        // element 1 : OfType(SystemEventType)         (valid leaf)
        // element 2 : Not(ElementOperand(0))          -> references back to 0 (cycle)
        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.And,
                    filterOperands: [new ElementOperand({ index: 1 }), new ElementOperand({ index: 2 })]
                },
                ofType("SystemEventType"),
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 0 })] }
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV25 - checkFilter rejects a self-reference hidden in the second operand of And", () => {
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");

        // element 0 : And(ElementOperand(1), ElementOperand(0))  -> second operand points to itself
        // element 1 : OfType(SystemEventType)
        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.And,
                    filterOperands: [new ElementOperand({ index: 1 }), new ElementOperand({ index: 0 })]
                },
                ofType("SystemEventType")
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV26 - checkFilter still accepts and correctly evaluates a deep VALID forward-reference chain", () => {
        // element 0 : Not(ElementOperand(1))
        // element 1 : Not(ElementOperand(2))
        // element 2 : OfType(SystemEventType)
        // => result == OfType(SystemEventType)  (double negation)
        const contentFilter = new ContentFilter({
            elements: [
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 1 })] },
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 2 })] },
                ofType("SystemEventType")
            ]
        });
        // DeviceFailureEventType is a subtype of SystemEventType => OfType true => result true
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");
        checkFilter(filterContext, contentFilter).should.eql(true);
        // EventQueueOverflowEventType is NOT a subtype of SystemEventType => OfType false => result false
        filterContext.eventSource = filterContext.findNodeByName("EventQueueOverflowEventType");
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV27 - checkFilter accepts a valid And-tree referencing forward leaves and evaluates it", () => {
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");

        // element 0 : And(ElementOperand(1), ElementOperand(2))
        // element 1 : OfType(SystemEventType)   (true for DeviceFailureEventType)
        // element 2 : OfType(BaseEventType)     (true for DeviceFailureEventType)
        const allTrue = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.And,
                    filterOperands: [new ElementOperand({ index: 1 }), new ElementOperand({ index: 2 })]
                },
                ofType("SystemEventType"),
                ofType("BaseEventType")
            ]
        });
        checkFilter(filterContext, allTrue).should.eql(true);

        // now make the second leaf false: OfType(AuditEventType) is not satisfied by DeviceFailureEventType
        const oneFalse = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.And,
                    filterOperands: [new ElementOperand({ index: 1 }), new ElementOperand({ index: 2 })]
                },
                ofType("SystemEventType"),
                ofType("AuditEventType")
            ]
        });
        checkFilter(filterContext, oneFalse).should.eql(false);
    });

    it("EV28 - checkFilter tolerates a null element in the elements array", () => {
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");

        // a null ExtensionObject decodes to a null element; the reference check must skip it
        // (just like checkFilterAtIndex) rather than dereferencing it.
        const contentFilter = new ContentFilter({
            elements: [ofType("SystemEventType")]
        });
        (contentFilter.elements as unknown[]).push(null);

        // must not throw; element #0 (OfType(SystemEventType)) still drives the result.
        checkFilter(filterContext, contentFilter).should.eql(true);
    });

    it("EV29 - checkFilter accepts an acyclic graph whose references are not strictly forward-ordered", () => {
        // element 0 : Not(ElementOperand(2))
        // element 1 : OfType(SystemEventType)              (leaf)
        // element 2 : Not(ElementOperand(1))               -> backward reference (1 < 2), but acyclic
        // => result == Not(Not(OfType(SystemEventType))) == OfType(SystemEventType)
        const contentFilter = new ContentFilter({
            elements: [
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 2 })] },
                ofType("SystemEventType"),
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 1 })] }
            ]
        });
        // DeviceFailureEventType is a subtype of SystemEventType => OfType true => result true
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");
        checkFilter(filterContext, contentFilter).should.eql(true);
        // EventQueueOverflowEventType is NOT a subtype of SystemEventType => OfType false => result false
        filterContext.eventSource = filterContext.findNodeByName("EventQueueOverflowEventType");
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV30 - checkFilter accepts a diamond (shared sub-element) reference graph", () => {
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");

        // element 0 : And(ElementOperand(1), ElementOperand(2))
        // element 1 : Not(ElementOperand(3))
        // element 2 : Not(ElementOperand(3))   -> element 3 is reached twice; this must NOT be flagged as a cycle
        // element 3 : OfType(AuditEventType)    (false for DeviceFailureEventType)
        // => And(Not(false), Not(false)) == And(true, true) == true
        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.And,
                    filterOperands: [new ElementOperand({ index: 1 }), new ElementOperand({ index: 2 })]
                },
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 3 })] },
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 3 })] },
                ofType("AuditEventType")
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(true);
    });

    it("EV31 - checkFilter rejects an operator carrying the wrong number of operands (Part 4 Table 118)", () => {
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");

        // Not expects exactly one operand; two are provided -> rejected (returns false)
        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.Not,
                    filterOperands: [new ElementOperand({ index: 1 }), new ElementOperand({ index: 1 })]
                },
                ofType("SystemEventType")
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV33 - checkFilter tolerates a reachable null sub-element (treated as a TRUE leaf)", () => {
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");

        // element 0 : Not(ElementOperand(1)) ; element 1 : null (a null ExtensionObject)
        // a null sub-element evaluates as TRUE (see checkFilterAtIndex) => Not(true) => false
        const contentFilter = new ContentFilter({
            elements: [{ filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 1 })] }]
        });
        (contentFilter.elements as unknown[]).push(null);

        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV34 - checkFilter rejects a malformed operator reached below the root element", () => {
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");

        // element 0 : Not(ElementOperand(1)) ; element 1 : Between with a single operand (expects 3)
        const contentFilter = new ContentFilter({
            elements: [
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 1 })] },
                { filterOperator: FilterOperator.Between, filterOperands: [new ElementOperand({ index: 0 })] }
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV35 - checkFilter evaluates an InList with only its left operand to false (Part 4 7.7.4)", () => {
        filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.AuditCertificateExpiredEvent");

        // "TRUE if operand[0] is equal to one or more of the remaining operands": with no remaining
        // operand nothing can match, so the element is FALSE rather than malformed. This is how an
        // alarm collector starts (the OPC Foundation CTT monitors the Server object with
        // "InList(ConditionId)" and fills the list later with ModifyMonitoredItems).
        const contentFilter = new ContentFilter({
            elements: [
                {
                    filterOperator: FilterOperator.InList,
                    filterOperands: [new SimpleAttributeOperand({ attributeId: AttributeIds.Value, browsePath: ["EventType"] })]
                }
            ]
        });
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV35b - validateContentFilter accepts an InList with 1..n operands and refuses one with none", () => {
        const conditionId = () =>
            new SimpleAttributeOperand({
                typeDefinitionId: resolveNodeId("ConditionType"),
                browsePath: [],
                attributeId: AttributeIds.NodeId
            });
        const literal = () =>
            new LiteralOperand({ value: new Variant({ dataType: DataType.NodeId, value: resolveNodeId("BaseEventType") }) });
        const inList = (filterOperands: (SimpleAttributeOperand | LiteralOperand)[]) =>
            new ContentFilter({ elements: [{ filterOperator: FilterOperator.InList, filterOperands }] });

        validateContentFilter(inList([conditionId()])).should.eql(StatusCodes.Good);
        validateContentFilter(inList([conditionId(), literal()])).should.eql(StatusCodes.Good);
        validateContentFilter(inList([conditionId(), literal(), literal()])).should.eql(StatusCodes.Good);
        validateContentFilter(inList([])).should.eql(StatusCodes.BadFilterOperandCountMismatch);
    });

    it("EV32 - checkFilter ignores an unreachable element, even a cyclic one (Part 4 7.7.1)", () => {
        // element 0 : OfType(SystemEventType)   (the only reachable element)
        // element 1 : Not(ElementOperand(2))    unreachable
        // element 2 : Not(ElementOperand(1))    unreachable cycle 1 -> 2 -> 1, must be ignored
        const contentFilter = new ContentFilter({
            elements: [
                ofType("SystemEventType"),
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 2 })] },
                { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 1 })] }
            ]
        });
        filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");
        checkFilter(filterContext, contentFilter).should.eql(true);
        filterContext.eventSource = filterContext.findNodeByName("EventQueueOverflowEventType");
        checkFilter(filterContext, contentFilter).should.eql(false);
    });

    it("EV36 - checkFilter evaluates an element referenced many times only once per event", () => {
        // element i (0 <= i < K) : And(ElementOperand(i+1), ElementOperand(i+1))
        // element K              : OfType(SystemEventType)
        // A shared reference is a valid (acyclic) graph, so validation accepts it; evaluating it
        // without memoization visits the leaf 2^K times (exponential in the filter size).
        const makeChain = (K: number) => {
            const elements: ContentFilterElementOptions[] = [];
            for (let i = 0; i < K; i++) {
                elements.push({
                    filterOperator: FilterOperator.And,
                    filterOperands: [new ElementOperand({ index: i + 1 }), new ElementOperand({ index: i + 1 })]
                });
            }
            elements.push(ofType("SystemEventType"));
            return new ContentFilter({ elements });
        };

        const originalGetNodeClass = filterContext.getNodeClass;
        let leafCalls = 0;
        filterContext.getNodeClass = function (this: FilterContextMock, nodeId: NodeId) {
            leafCalls++;
            return originalGetNodeClass.call(this, nodeId);
        };
        try {
            const contentFilter = makeChain(20);
            validateContentFilter(contentFilter).should.eql(StatusCodes.Good);

            filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");
            leafCalls = 0;
            checkFilter(filterContext, contentFilter).should.eql(true);
            // the OfType leaf asks for two node classes (operand type + event source): one evaluation
            leafCalls.should.eql(2);

            filterContext.eventSource = filterContext.findNodeByName("EventQueueOverflowEventType");
            leafCalls = 0;
            checkFilter(filterContext, contentFilter).should.eql(false);
            leafCalls.should.eql(2);

            // a chain near the MaxWhereClauseParameters limit stays linear
            filterContext.eventSource = filterContext.findNodeByName("DeviceFailureEventType");
            checkFilter(filterContext, makeChain(499)).should.eql(true);
        } finally {
            filterContext.getNodeClass = originalGetNodeClass;
        }
    });

    describe("EV37 - checkFilter with operands of different data types, or null", () => {
        const date = new Date(Date.UTC(2026, 0, 1));
        const guid = "72962B91-FA75-4AE6-8D28-B404DC7DAF63";
        const samples: Variant[] = [
            new Variant(),
            new Variant({ dataType: DataType.Boolean, value: true }),
            new Variant({ dataType: DataType.Int32, value: 1 }),
            new Variant({ dataType: DataType.Double, value: 1.5 }),
            new Variant({ dataType: DataType.String, value: "text" }),
            new Variant({ dataType: DataType.DateTime, value: date }),
            new Variant({ dataType: DataType.Guid, value: guid }),
            new Variant({ dataType: DataType.ByteString, value: Buffer.from("abc") }),
            new Variant({ dataType: DataType.NodeId, value: resolveNodeId("i=85") }),
            new Variant({ dataType: DataType.LocalizedText, value: { text: "text" } }),
            new Variant({ dataType: DataType.QualifiedName, value: { name: "name" } })
        ];
        const nullTypes = [
            DataType.String,
            DataType.DateTime,
            DataType.Guid,
            DataType.ByteString,
            DataType.NodeId,
            DataType.LocalizedText,
            DataType.QualifiedName
        ];
        const nulls = nullTypes.map((dataType) => {
            const v = new Variant();
            v.dataType = dataType;
            v.value = null; // as a binary message or an event field can give it
            return v;
        });
        const evaluate = (op: FilterOperator, ...values: Variant[]) =>
            checkFilter(
                filterContext,
                new ContentFilter({
                    elements: [{ filterOperator: op, filterOperands: values.map((value) => new LiteralOperand({ value })) }]
                })
            );

        it("gives a boolean for each pair of operands", () => {
            const all = [...samples, ...nulls];
            for (const a of all) {
                for (const b of all) {
                    for (const op of [FilterOperator.Equals, FilterOperator.LessThan, FilterOperator.GreaterThanOrEqual]) {
                        evaluate(op, a, b).should.be.a.Boolean();
                    }
                    evaluate(FilterOperator.Between, a, b, a).should.be.a.Boolean();
                }
            }
        });
        it("a value equals itself, and a DateTime, a Guid, a ByteString or a NodeId equals no other sample", () => {
            for (const a of samples.slice(1)) {
                evaluate(FilterOperator.Equals, a, a).should.eql(true);
            }
            for (const a of samples.slice(5, 9)) {
                for (const b of [...samples, ...nulls].filter((v) => v !== a)) {
                    evaluate(FilterOperator.Equals, a, b).should.eql(false);
                }
            }
        });
        it("compares an ElementOperand with a DateTime", () => {
            const contentFilter = new ContentFilter({
                elements: [
                    {
                        filterOperator: FilterOperator.Equals,
                        filterOperands: [new LiteralOperand({ value: samples[5] }), new ElementOperand({ index: 1 })]
                    },
                    {
                        filterOperator: FilterOperator.Equals,
                        filterOperands: [new LiteralOperand({ value: samples[2] }), new LiteralOperand({ value: samples[2] })]
                    }
                ]
            });
            checkFilter(filterContext, contentFilter).should.eql(false);
        });

        const T = new Variant({ dataType: DataType.Boolean, value: true });
        const F = new Variant({ dataType: DataType.Boolean, value: false });
        const N = new Variant();
        // the result of an element: Not tells FALSE from NULL
        const resultOf = (op: FilterOperator, ...filterOperands: (LiteralOperand | SimpleAttributeOperand)[]) => {
            const element = { filterOperator: op, filterOperands };
            if (checkFilter(filterContext, new ContentFilter({ elements: [element] }))) {
                return true;
            }
            const not = { filterOperator: FilterOperator.Not, filterOperands: [new ElementOperand({ index: 1 })] };
            return checkFilter(filterContext, new ContentFilter({ elements: [not, element] })) ? false : null;
        };
        const literal = (value: Variant) => new LiteralOperand({ value });

        it("combines TRUE, FALSE and NULL as Part 4 Table 123 (And) and Table 124 (Or)", () => {
            const table = (op: FilterOperator) => [T, F, N].map((a) => [T, F, N].map((b) => resultOf(op, literal(a), literal(b))));
            should(table(FilterOperator.And)).eql([
                [true, false, null],
                [false, false, false],
                [null, false, null]
            ]);
            should(table(FilterOperator.Or)).eql([
                [true, true, true],
                [true, false, null],
                [true, null, null]
            ]);
            should(resultOf(FilterOperator.Not, literal(N))).eql(null);
        });
        it("a comparison with a null operand is NULL", () => {
            for (const n of [N, ...nulls]) {
                for (const other of [n, samples[2]]) {
                    const canBeEmpty = n.dataType === DataType.String || n.dataType === DataType.ByteString;
                    if (other === n && canBeEmpty) continue; // see "null and empty values"
                    for (const op of [FilterOperator.Equals, FilterOperator.LessThan, FilterOperator.GreaterThanOrEqual]) {
                        should(resultOf(op, literal(n), literal(other))).eql(null);
                        should(resultOf(op, literal(other), literal(n))).eql(null);
                    }
                }
                should(resultOf(FilterOperator.Between, literal(samples[2]), literal(n), literal(samples[2]))).eql(null);
            }
        });
        it("an event field that is absent, or that gives a bad StatusCode, is a null operand", () => {
            filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode");
            const field = (name: string) => new SimpleAttributeOperand({ attributeId: AttributeIds.Value, browsePath: [name] });
            const five = literal(new Variant({ dataType: DataType.UInt16, value: 5 }));
            should(resultOf(FilterOperator.Equals, field("NoSuchField"), five)).eql(null);
            should(resultOf(FilterOperator.InList, field("NoSuchField"), literal(samples[8]))).eql(null);
            setSeverity({ dataType: DataType.UInt16, value: 6 });
            should(resultOf(FilterOperator.Equals, field("Severity"), five)).eql(false);
            filterContext.setValue("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode.Severity", {
                dataType: DataType.StatusCode,
                value: StatusCodes.BadWaitingForInitialData
            });
            should(resultOf(FilterOperator.Equals, field("Severity"), five)).eql(null);
            setSeverity({ dataType: DataType.UInt16, value: 6 });
        });
        const v = (dataType: DataType, value: unknown) =>
            new Variant({ dataType, arrayType: VariantArrayType.Scalar, value } as VariantOptionsT<unknown, DataType>);
        const compare = (a: Variant, b: Variant) =>
            [FilterOperator.LessThan, FilterOperator.Equals, FilterOperator.GreaterThan].map((op) => evaluate(op, a, b));
        const [less, equal, greater, none] = [
            [true, false, false],
            [false, true, false],
            [false, false, true],
            [false, false, false]
        ];
        it("compares the numeric data types by value", () => {
            const types = [DataType.SByte, DataType.Byte, DataType.Int16, DataType.UInt16, DataType.Int32, DataType.UInt32];
            const five = [...types, DataType.Float, DataType.Double].map((dataType) => v(dataType, 5));
            five.push(v(DataType.Int64, [0, 5]), v(DataType.UInt64, [0, 5]));
            for (const a of five) {
                for (const b of five) {
                    compare(a, b).should.eql(equal);
                }
                compare(a, v(DataType.Float, 5.5)).should.eql(less);
                compare(a, v(DataType.Int64, [0xffffffff, 0xffffffff])).should.eql(greater); // -1
                compare(a, v(DataType.UInt64, [0xffffffff, 0xffffffff])).should.eql(less);
                compare(a, v(DataType.Double, Number.NaN)).should.eql(none);
            }
        });
        it("applies the implicit conversions of Part 4 Table 121 to a String, a Boolean and a LocalizedText", () => {
            const s = (text: string) => v(DataType.String, text);
            compare(s("10"), v(DataType.Int32, 9)).should.eql(greater);
            compare(s("10"), v(DataType.Int64, [0, 10])).should.eql(equal);
            compare(s("ten"), v(DataType.Int32, 9)).should.eql(none);
            compare(s(""), v(DataType.Int32, 0)).should.eql(none);
            compare(s("TRUE"), T).should.eql(equal);
            compare(T, v(DataType.Int32, 1)).should.eql(equal);
            compare(s("text"), v(DataType.LocalizedText, { text: "text" })).should.eql(equal);
            compare(s("Text"), s("text")).should.not.eql(equal); // case sensitive
            compare(s(guid.toLowerCase()), v(DataType.Guid, guid)).should.eql(equal);
        });
        it("gives FALSE for two data types with no conversion between them", () => {
            const pairs = [
                [samples[5], samples[2]], // DateTime, Int32
                [samples[8], samples[2]], // NodeId, Int32
                [samples[7], samples[4]], // ByteString, String
                [samples[9], samples[2]], // LocalizedText, Int32
                [samples[6], samples[3]] // Guid, Double
            ];
            for (const [a, b] of pairs) {
                compare(a, b).should.eql(none);
                compare(b, a).should.eql(none);
                should(resultOf(FilterOperator.LessThan, literal(a), literal(b))).eql(false);
            }
        });
        it("an empty LocalizedText or QualifiedName is a value, not a null operand", () => {
            const empty = v(DataType.LocalizedText, { text: "" });
            compare(empty, v(DataType.LocalizedText, { text: "" })).should.eql(equal);
            compare(empty, v(DataType.String, "")).should.eql(equal);
            compare(empty, samples[9]).should.eql(less);
            should(resultOf(FilterOperator.Equals, literal(empty), literal(samples[9]))).eql(false);
            const noName = v(DataType.QualifiedName, { name: "" });
            compare(noName, v(DataType.QualifiedName, { name: "" })).should.eql(equal);
            should(resultOf(FilterOperator.Equals, literal(noName), literal(samples[10]))).eql(false);
        });
        it("converts an array of length 1 to a scalar", () => {
            const array = (dataType: DataType, value: unknown) =>
                new Variant({ dataType, arrayType: VariantArrayType.Array, value } as VariantOptionsT<unknown, DataType>);
            const five = v(DataType.Int32, 5);
            compare(array(DataType.Int32, [1]), five).should.eql(less);
            compare(array(DataType.Int32, new Int32Array([5])), five).should.eql(equal);
            compare(array(DataType.Int64, [[0, 6]]), five).should.eql(greater);
            compare(array(DataType.String, ["text"]), samples[4]).should.eql(equal);
            should(resultOf(FilterOperator.Not, literal(array(DataType.Boolean, [false])))).eql(true);
            should(resultOf(FilterOperator.Equals, literal(array(DataType.String, [null])), literal(samples[4]))).eql(null);
            compare(array(DataType.Int32, [5, 5]), five).should.eql(none);
            compare(array(DataType.Int32, []), five).should.eql(none);
        });
        const str = (value: string) => v(DataType.String, value);
        const int = (value: number) => v(DataType.Int32, value);
        const dataType = (name: string) => v(DataType.NodeId, resolveNodeId(name));

        it("IsNull is TRUE for a null value, and for a StatusCode in place of the value of a field", () => {
            filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode");
            const field = (name: string) => new SimpleAttributeOperand({ attributeId: AttributeIds.Value, browsePath: [name] });
            for (const n of [N, ...nulls]) {
                should(resultOf(FilterOperator.IsNull, literal(n))).eql(true);
            }
            for (const a of samples.slice(1)) {
                should(resultOf(FilterOperator.IsNull, literal(a))).eql(false);
            }
            should(resultOf(FilterOperator.IsNull, field("NoSuchField"))).eql(true);
            should(resultOf(FilterOperator.IsNull, field("Severity"))).eql(false);
            filterContext.setValue("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode.Severity", {
                dataType: DataType.StatusCode,
                value: StatusCodes.BadWaitingForInitialData
            });
            should(resultOf(FilterOperator.IsNull, field("Severity"))).eql(true);
            // a Cast is the only operator that reads this StatusCode
            const elements = [
                {
                    filterOperator: FilterOperator.Equals,
                    filterOperands: [
                        new ElementOperand({ index: 1 }),
                        literal(v(DataType.UInt32, StatusCodes.BadWaitingForInitialData.value))
                    ]
                },
                { filterOperator: FilterOperator.Cast, filterOperands: [field("Severity"), literal(dataType("UInt32"))] }
            ];
            checkFilter(filterContext, new ContentFilter({ elements })).should.eql(true);
            setSeverity({ dataType: DataType.UInt16, value: 6 });
        });

        it("Like matches the patterns of Part 4 Table 120", () => {
            const like = (text: string, pattern: string) =>
                resultOf(FilterOperator.Like, literal(str(text)), literal(str(pattern)));
            const cases: [string, string[], string[]][] = [
                ["main%", ["main", "mainland"], ["Main", "the main"]],
                ["%en%", ["entail", "green", "content"], ["e n", ""]],
                ["5[%]", ["5%"], ["5", "55"]],
                ["_ould", ["would", "could", "\u{1F600}ould"], ["ould", "should"]],
                ["5[_]", ["5_"], ["55"]],
                ["\\\\\\%\\_", ["\\%_"], ["\\ab"]],
                ["abc[13-68]", ["abc1", "abc3", "abc4", "abc5", "abc6", "abc8"], ["abc2", "abc7", "abc", "abc-"]],
                ["xyz[c-f]", ["xyzc", "xyzf"], ["xyzb", "xyzg"]],
                ["ABC[^13-5]", ["ABC2", "ABC6"], ["ABC1", "ABC3", "ABC4", "ABC5", "ABC"]],
                ["Th[ia][ts]%", ["That is fine", "This is fine", "That as one"], ["Then at any"]],
                ["a%b%c", ["abc", "a1b2b3c"], ["ab", "acb"]],
                ["a.c*", ["a.c*"], ["abcc"]],
                ["%", ["", "text", "two\nlines"], []],
                ["", [""], ["a"]]
            ];
            for (const [pattern, matches, others] of cases) {
                for (const text of matches) {
                    should(like(text, pattern)).eql(true, `${text} like ${pattern}`);
                }
                for (const text of others) {
                    should(like(text, pattern)).eql(false, `${text} not like ${pattern}`);
                }
            }
            should(like("abc", "[abc")).eql(null); // the list is not closed
            should(like("a".repeat(5000), `${"%a".repeat(2000)}b`)).not.eql(true); // and it answers at once
        });
        it("Like takes the operands that convert to a String without a Cast", () => {
            const like = (a: Variant, pattern: string) => resultOf(FilterOperator.Like, literal(a), literal(str(pattern)));
            should(like(samples[9], "te%")).eql(true); // LocalizedText
            should(like(samples[10], "na%")).eql(true); // QualifiedName
            should(like(samples[8], "i=85")).eql(true); // NodeId
            should(like(v(DataType.NodeId, resolveNodeId("ns=2;s=Pump")), "ns=2;%Pump")).eql(true);
            should(like(int(5), "5")).eql(false);
            should(like(N, "%")).eql(null);
        });

        // the value of Cast(value, dataType) or of a bitwise operator, seen by the operator Equals
        const elementEquals = (op: FilterOperator, a: Variant, b: Variant, expected: Variant) =>
            checkFilter(
                filterContext,
                new ContentFilter({
                    elements: [
                        {
                            filterOperator: FilterOperator.Equals,
                            filterOperands: [new ElementOperand({ index: 1 }), literal(expected)]
                        },
                        { filterOperator: op, filterOperands: [literal(a), literal(b)] }
                    ]
                })
            );
        const isNullElement = (op: FilterOperator, a: Variant, b: Variant) =>
            checkFilter(
                filterContext,
                new ContentFilter({
                    elements: [
                        { filterOperator: FilterOperator.IsNull, filterOperands: [new ElementOperand({ index: 1 })] },
                        { filterOperator: op, filterOperands: [literal(a), literal(b)] }
                    ]
                })
            );
        const arr = (type: DataType, ...value: unknown[]) =>
            new Variant({ dataType: type, arrayType: VariantArrayType.Array, value });
        const nullArray = (type: DataType) => {
            const variant = arr(type);
            variant.value = null;
            return variant;
        };
        const equals = (a: Variant, b: Variant) => resultOf(FilterOperator.Equals, literal(a), literal(b));
        const inList = (a: Variant, ...others: Variant[]) => resultOf(FilterOperator.InList, ...[a, ...others].map(literal));

        it("Equals and InList compare arrays element by element", () => {
            const a = arr(DataType.Int32, 1, 2);
            should(equals(a, arr(DataType.Int32, 1, 2))).eql(true);
            should(equals(a, arr(DataType.Int32, 1, 3))).eql(false);
            should(equals(a, arr(DataType.Int32, 1, 2, 3))).eql(false);
            should(equals(a, arr(DataType.Double, 1, 2))).eql(true); // the implicit conversion of each element
            should(equals(a, arr(DataType.Guid))).eql(false);
            should(equals(a, int(1))).eql(false);
            should(equals(arr(DataType.Int32, 1), int(1))).eql(true); // an array of length 1 is a scalar
            const text = (value: string) => ({ text: value });
            const texts = arr(DataType.LocalizedText, text("a"), text("b"));
            should(equals(texts, arr(DataType.String, "a", "b"))).eql(true);
            const int64 = (...value: number[][]) => arr(DataType.Int64, ...value);
            should(equals(int64([0, 1], [0, 2]), int64([0, 1], [0, 2]))).eql(true);
            should(equals(int64([0, 1], [0, 2]), int64([0, 1], [1, 2]))).eql(false);
            should(inList(a, int(1), arr(DataType.Int32, 2, 1), arr(DataType.Int32, 1, 2))).eql(true);
            should(inList(a, int(1), arr(DataType.Int32, 2, 1))).eql(false);
        });
        it("a matrix is equal to a matrix with the same dimensions", () => {
            const matrix = (...dimensions: number[]) =>
                new Variant({
                    dataType: DataType.Int32,
                    arrayType: VariantArrayType.Matrix,
                    dimensions,
                    value: [1, 2, 3, 4, 5, 6]
                });
            should(equals(matrix(2, 3), matrix(2, 3))).eql(true);
            should(equals(matrix(2, 3), matrix(3, 2))).eql(false);
            should(equals(matrix(2, 3), arr(DataType.Int32, 1, 2, 3, 4, 5, 6))).eql(false);
        });
        it("null and empty values of the same data type are equal, for Equals and InList only", () => {
            const nullOf = (type: DataType) => nulls.find((n) => n.dataType === type) as Variant;
            const pairs: [Variant, Variant][] = [
                [nullOf(DataType.String), str("")],
                [nullOf(DataType.ByteString), v(DataType.ByteString, Buffer.alloc(0))],
                [nullArray(DataType.Int32), arr(DataType.Int32)]
            ];
            for (const [none, empty] of pairs) {
                for (const [a, b] of [
                    [none, empty],
                    [empty, none],
                    [none, none],
                    [empty, empty]
                ]) {
                    should(equals(a, b)).eql(true);
                    should(inList(a, int(5), b)).eql(true);
                }
                should(resultOf(FilterOperator.LessThanOrEqual, literal(none), literal(empty))).eql(null);
                should(resultOf(FilterOperator.IsNull, literal(none))).eql(true);
                should(resultOf(FilterOperator.IsNull, literal(empty))).eql(false);
            }
            should(equals(nullOf(DataType.String), str("a"))).eql(null);
            should(equals(nullOf(DataType.String), v(DataType.ByteString, Buffer.alloc(0)))).eql(null);
            should(equals(nullArray(DataType.Int32), arr(DataType.Double))).eql(null);
            should(equals(N, str(""))).eql(null);
        });
        it("Cast converts each element of an array", () => {
            const numbers = arr(DataType.String, "1", "2");
            elementEquals(FilterOperator.Cast, numbers, dataType("Int32"), arr(DataType.Int32, 1, 2));
            elementEquals(FilterOperator.Cast, arr(DataType.Int32, 1, 2), dataType("Int64"), arr(DataType.Int64, [0, 1], [0, 2]));
            elementEquals(FilterOperator.Cast, arr(DataType.Int32), dataType("Double"), arr(DataType.Double));
            // one element that has no conversion makes the result NULL
            should(isNullElement(FilterOperator.Cast, arr(DataType.String, "1", "x"), dataType("Int32"))).eql(true);
            should(isNullElement(FilterOperator.Cast, arr(DataType.String, "1", null), dataType("Int32"))).eql(true);
        });
        it("an array is not TRUE nor FALSE", () => {
            const booleans = arr(DataType.Boolean, true, true);
            should(resultOf(FilterOperator.And, literal(T), literal(booleans))).eql(null);
            should(resultOf(FilterOperator.Not, literal(booleans))).eql(null);
        });
        it("the number of array elements that one evaluation compares has a maximum", () => {
            const zeros = (length: number) =>
                new Variant({ dataType: DataType.Int32, arrayType: VariantArrayType.Array, value: new Int32Array(length) });
            should(equals(zeros(100_000), zeros(100_000))).eql(true);
            should(equals(zeros(100_001), zeros(100_001))).eql(null);
            // the dimensions of a matrix count too
            const ones = (length: number) =>
                new Variant({
                    dataType: DataType.Int32,
                    arrayType: VariantArrayType.Matrix,
                    dimensions: new Array(length).fill(1),
                    value: [1]
                });
            should(equals(ones(1000), ones(1000))).eql(true);
            should(equals(ones(100_001), ones(100_001))).eql(null);
        });
        it("Cast converts a value as in Part 4 Table 121", () => {
            const guidBytes = Buffer.from("912b967275fae64a8d28b404dc7daf63", "hex");
            const cases: [Variant, string, Variant][] = [
                [v(DataType.Double, 1.5), "Int32", int(2)],
                [v(DataType.Double, 200), "Byte", v(DataType.Byte, 200)],
                [int(-1), "Int64", v(DataType.Int64, [0xffffffff, 0xffffffff])],
                [v(DataType.Int64, [0, 7]), "UInt16", v(DataType.UInt16, 7)],
                [int(3), "Boolean", T],
                [v(DataType.UInt64, [0, 0]), "Boolean", F],
                [T, "String", str("1")],
                [int(12), "String", str("12")],
                [str(" 12 "), "Int32", int(12)],
                [str("1.5e1"), "Double", v(DataType.Double, 15)],
                [str("9007199254740993"), "Int64", v(DataType.Int64, [0x200000, 1])],
                [samples[5], "String", str("2026-01-01T00:00:00.000Z")],
                [str("2026-01-01T00:00:00Z"), "DateTime", samples[5]],
                [str(guid), "Guid", samples[6]],
                [samples[6], "ByteString", v(DataType.ByteString, guidBytes)],
                [v(DataType.ByteString, guidBytes), "Guid", samples[6]],
                [str("i=85"), "NodeId", samples[8]],
                [samples[8], "String", str("i=85")],
                [samples[10], "String", str("name")],
                [str("text"), "LocalizedText", samples[9]],
                [v(DataType.StatusCode, StatusCodes.BadUserAccessDenied), "UInt16", v(DataType.UInt16, 0x801f)]
            ];
            for (const [a, type, expected] of cases) {
                should(elementEquals(FilterOperator.Cast, a, dataType(type), expected)).eql(true, `${a.toString()} to ${type}`);
            }
        });
        it("Cast is NULL when the value does not convert", () => {
            const cases: [Variant, Variant][] = [
                [int(-1), dataType("UInt32")],
                [int(300), dataType("Byte")],
                [v(DataType.Double, Number.NaN), dataType("Int32")],
                [v(DataType.Double, 1e300), dataType("Float")],
                [str("ten"), dataType("Int32")],
                [str("yes"), dataType("Boolean")],
                [str("not a date"), dataType("DateTime")],
                [str("ns=1;g=bad"), dataType("NodeId")],
                [samples[8], dataType("Int32")],
                [N, dataType("Int32")],
                [int(1), dataType("BaseObjectType")], // not a DataType
                [int(1), dataType("Number")], // abstract
                [int(1), int(6)]
            ];
            for (const [a, type] of cases) {
                should(isNullElement(FilterOperator.Cast, a, type)).eql(true, `${a.toString()} to ${type.toString()}`);
            }
        });
        it("BitwiseAnd and BitwiseOr give an integer of the size of the largest operand", () => {
            const { BitwiseAnd, BitwiseOr } = FilterOperator;
            elementEquals(BitwiseAnd, int(0b1100), int(0b0110), int(0b0100)).should.eql(true);
            elementEquals(BitwiseOr, int(0b1100), int(0b0110), int(0b1110)).should.eql(true);
            elementEquals(
                BitwiseAnd,
                v(DataType.SByte, -1),
                v(DataType.UInt32, 0xffffffff),
                v(DataType.UInt32, 0xffffffff)
            ).should.eql(true);
            elementEquals(BitwiseOr, v(DataType.Byte, 1), v(DataType.UInt64, [1, 0]), v(DataType.UInt64, [1, 1])).should.eql(true);
            elementEquals(BitwiseAnd, v(DataType.Int64, [0xffffffff, 0xffffffff]), int(-2), int(-2)).should.eql(true);
            isNullElement(BitwiseAnd, int(1), v(DataType.Double, 1)).should.eql(true);
            isNullElement(BitwiseOr, int(1), N).should.eql(true);
            // the result is a Boolean for And, Or, Not and for the filter itself
            should(resultOf(BitwiseAnd, literal(int(6)), literal(int(2)))).eql(true);
            should(resultOf(BitwiseAnd, literal(v(DataType.Int64, [0, 6])), literal(v(DataType.Int64, [0, 1])))).eql(false);
        });
        it("InList compares operand 0 with each other operand as Equals does", () => {
            const inList = (...values: Variant[]) => resultOf(FilterOperator.InList, ...values.map(literal));
            for (const a of samples.slice(1)) {
                should(inList(a, N, a)).eql(true);
            }
            should(inList(samples[4], samples[5], samples[8])).eql(false);
            should(inList(int(7), int(3), int(5), int(7))).eql(true);
            should(inList(int(7), int(3), v(DataType.UInt16, 7))).eql(true);
            should(inList(int(7), int(3), str("7"))).eql(true);
            should(inList(int(7), int(3), int(5))).eql(false);
            should(inList(samples[8], v(DataType.NodeId, resolveNodeId("ns=9;s=Unknown")), samples[8])).eql(true);
            should(inList(int(7), N, int(7))).eql(true);
            should(inList(int(7), N, int(5))).eql(null);
            should(inList(N, int(7))).eql(null);
        });
        it("InList is NULL for an event field that gives a bad StatusCode", () => {
            filterContext.eventSource = filterContext.findNodeByName("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode");
            const severity = new SimpleAttributeOperand({ attributeId: AttributeIds.Value, browsePath: ["Severity"] });
            setSeverity({ dataType: DataType.UInt16, value: 6 });
            should(resultOf(FilterOperator.InList, severity, literal(int(5)), literal(int(6)))).eql(true);
            filterContext.setValue("RootFolder.Objects.Server.VariableWithAlarm.AlarmNode.Severity", {
                dataType: DataType.StatusCode,
                value: StatusCodes.BadWaitingForInitialData
            });
            should(resultOf(FilterOperator.InList, severity, literal(int(5)), literal(int(6)))).eql(null);
            setSeverity({ dataType: DataType.UInt16, value: 6 });
        });
    });
});
