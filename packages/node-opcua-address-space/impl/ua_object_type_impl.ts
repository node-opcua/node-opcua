/**
 * @module node-opcua-address-space
 */

import type {
    AddObjectOptions,
    AddReferenceOpts,
    BaseNodeEvents,
    InstantiateObjectOptions,
    ISessionContext,
    UAObject,
    UAObjectType
} from "node-opcua-address-space-base";
import { assert } from "node-opcua-assert";
import { AttributeIds, type LocalizedTextLike, NodeClass } from "node-opcua-data-model";
import { DataValue, type DataValueLike } from "node-opcua-data-value";
import type { NodeId } from "node-opcua-nodeid";
import { StatusCodes } from "node-opcua-status-code";
import { DataType } from "node-opcua-variant";

import { SessionContext } from "../api/session_context.js";
import { initialize_properties_and_components } from "./_instantiate_helpers.js";
import type { AddressSpacePrivate } from "./address_space_private.js";
import { BaseNodeImpl, type InternalBaseNodeOptions } from "./base_node_impl.js";
import { ToStringBuilder, UAObjectType_toString } from "./base_node_private.js";
import { construct_isSubtypeOf, get_subtypeOf, get_subtypeOfObj } from "./tool_isSubtypeOf.js";
import { assertUnusedChildBrowseName, topMostParentIsObjectTypeOrVariableType } from "./ua_variable_type_impl.js";

export interface UAObjectTypeOptions extends InternalBaseNodeOptions {
    isAbstract?: boolean | null;
    /** the EventNotifier the nodeset declared; see UAObjectTypeImpl.eventNotifier */
    eventNotifier?: number;
}

export class UAObjectTypeImpl extends BaseNodeImpl<BaseNodeEvents> implements UAObjectType {
    public readonly nodeClass = NodeClass.ObjectType;
    public readonly isAbstract: boolean;
    /**
     * the EventNotifier the nodeset declared. The XSD allows it on a UAObjectType and nodesets use
     * it, but nothing here held it: the attribute was dropped at load, and -- because the name was
     * then free -- a child called EventNotifier claimed `eventNotifier` through the shared child
     * accessors, so reading it handed back a BaseNode. PublishedEventsType is such a type.
     */
    public readonly eventNotifier: number;
    /**
     * returns true if the object has some opcua methods
     */
    public get hasMethods(): boolean {
        return this.getMethods().length > 0;
    }
    public get subtypeOf(): NodeId | null {
        return get_subtypeOf.call(this);
    }

    public get subtypeOfObj(): UAObjectType | null {
        return get_subtypeOfObj.call(this) as unknown as UAObjectType;
    }

    public isSubtypeOf = construct_isSubtypeOf<UAObjectType>(UAObjectTypeImpl);
    /** @deprecated - use  isSubtypeOf instead */
    public isSupertypeOf = construct_isSubtypeOf<UAObjectType>(UAObjectTypeImpl);

    constructor(options: UAObjectTypeOptions) {
        super(options);
        this.isAbstract = options.isAbstract ?? false;
        this.eventNotifier = options.eventNotifier ?? 0;
    }

    public readAttribute(context: ISessionContext, attributeId: AttributeIds): DataValue {
        assert(context instanceof SessionContext);
        const deniedByBrowse = this._readDeniedByBrowse(context, attributeId);
        if (deniedByBrowse) {
            return deniedByBrowse;
        }

        const options: DataValueLike = {};
        switch (attributeId) {
            case AttributeIds.IsAbstract:
                options.value = {
                    dataType: DataType.Boolean,
                    value: !!this.isAbstract
                };
                options.statusCode = StatusCodes.Good;
                break;
            default:
                return BaseNodeImpl.prototype.readAttribute.call(this, context, attributeId);
        }
        return new DataValue(options);
    }

    /**
     * instantiate an object of this UAObjectType
     * The instantiation takes care of object type inheritance when constructing inner properties and components.

     * @param options
     * @param options.browseName
     * @param [options.description]
     * @param [options.organizedBy] the parent Folder holding this object 
     * @param [options.componentOf] the parent Object holding this object
     * @param [options.addInOf]
     * @param [options.notifierOf]
     * @param [options.eventSourceOf]
     * @param [options.optionals = [] name of the optional child to create
     * @param [options.modellingRule]
     * @param [options.encodingOf]
     *
     *
     * Note : HasComponent usage scope
     *
     *    Source          |     Destination
     * -------------------+---------------------------
     *  Object            | Object, Variable,Method
     *  ObjectType        |
     * -------------------+---------------------------
     *  DataVariable      | Variable
     *  DataVariableType  |
     */
    public instantiate(options: InstantiateObjectOptions): UAObject {
        const addressSpace = this.addressSpace as AddressSpacePrivate;
        assert(!this.isAbstract, "cannot instantiate abstract UAObjectType");

        assert(options, "missing option object");
        assert(
            typeof options.browseName === "string" || (options.browseName !== null && typeof options.browseName === "object"),
            "expecting a browse name"
        );

        assert(!Object.hasOwn(options, "propertyOf"), "an Object shall not be a PropertyOf an other object");
        assert(!Object.hasOwn(options, "optional"), "do you mean optionals ?");

        assertUnusedChildBrowseName(addressSpace, options);

        const baseObjectType = addressSpace.findObjectType("BaseObjectType") as UAObjectType;
        assert(baseObjectType, "BaseObjectType must be defined in the address space");

        // caller-supplied references (typically an inverse aggregate reference to a
        // parent that has no dedicated option, e.g. HasOrderedComponent) are created
        // with the node, so the NodeIdManager sees the parent when naming it.
        const references: AddReferenceOpts[] = options.references ? [...options.references] : [];

        const copyAlsoModellingRules = topMostParentIsObjectTypeOrVariableType(addressSpace, options);

        // the RolePermissions and AccessRestrictions of the ObjectType node guard the type node itself:
        // the instance does not take them (its members take those of their declarations, see _clone)
        const opts: AddObjectOptions = {
            browseName: options.browseName,
            componentOf: options.componentOf,
            displayName: options.displayName || "",
            description:
                options.description === undefined
                    ? (this.description?.clone() as LocalizedTextLike | undefined)
                    : options.description,
            encodingOf: options.encodingOf,
            eventSourceOf: options.eventSourceOf,
            notifierOf: options.notifierOf,
            organizedBy: options.organizedBy,
            parentNodeId: options.parentNodeId,
            addInOf: options.addInOf,
            references,

            typeDefinition: this.nodeId,

            nodeId: options.nodeId,

            eventNotifier: options.eventNotifier === undefined ? 0 : options.eventNotifier,

            modellingRule: options.modellingRule
        };

        const namespace = options.namespace || this.addressSpace.getOwnNamespace();

        const instance = namespace.addObject(opts);

        const copyAlsoAllOptionals = options.copyAlsoAllOptionals || false;
        initialize_properties_and_components(
            instance,
            baseObjectType,
            this,
            copyAlsoModellingRules,
            copyAlsoAllOptionals,
            options.optionals
        );

        assert(instance.typeDefinition.toString() === this.nodeId.toString());

        instance.install_extra_properties();

        if (this._postInstantiateFunc) {
            this._postInstantiateFunc(instance, this, options);
        }

        return instance;
    }

    public toString(): string {
        const options = new ToStringBuilder();
        UAObjectType_toString.call(this, options);
        return options.toString();
    }
}
