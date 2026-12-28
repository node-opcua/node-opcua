/**
 * @module node-opcua-address-space-store
 *
 * Nodes and references added to the store while it runs, with the options the object
 * namespace takes (browseName, componentOf/organizedBy/propertyOf, typeDefinition, dataType,
 * value): the records go into the columns and the view comes back.
 */

import {
    AccessLevelFlag,
    AttributeIds,
    type LocalizedTextLike,
    NodeClass,
    QualifiedName,
    type QualifiedNameLike
} from "node-opcua-data-model";
import { NodeId, type NodeIdLike, NodeIdType, resolveNodeId, sameNodeId } from "node-opcua-nodeid";
import { Argument, type ArgumentOptions } from "node-opcua-types";
import { DataType, VariantArrayType, type VariantLike } from "node-opcua-variant";
import type { NodeRecord, RolePermissionEntry } from "../node_store.js";
import type { StoreAddressSpace } from "./store_address_space.js";
import type { StoreMethodView } from "./store_method_view.js";
import type { StoreNodeView, VariableBinding } from "./store_node_view.js";
import type { StoreVariableView } from "./store_variable_view.js";

/**
 * a node named by its view or its NodeId. `null` is accepted so that the answer of findNode() can be
 * passed as it is; it is reported as an error naming the option, never taken as "no node"
 */
type NodeRef = StoreNodeView | NodeIdLike | null;

export interface StoreAddNodeOptions {
    browseName: QualifiedNameLike;
    /** allocated in the namespace when omitted: numeric, from 1000 up */
    nodeId?: NodeIdLike;
    /** the namespace of an allocated nodeId and of a string browse name; the last registered one when omitted */
    namespaceIndex?: number;
    displayName?: LocalizedTextLike;
    description?: LocalizedTextLike;
    componentOf?: NodeRef;
    organizedBy?: NodeRef;
    propertyOf?: NodeRef;
    typeDefinition?: NodeRef;
    /** more references, both ends written */
    references?: { referenceType: NodeIdLike; isForward?: boolean; nodeId: NodeRef }[];
    accessRestrictions?: number;
    rolePermissions?: readonly RolePermissionEntry[];
}

export interface StoreAddVariableOptions extends StoreAddNodeOptions {
    /** a DataType node, or the name of a built-in type ("Double") */
    dataType: NodeRef;
    valueRank?: number;
    accessLevel?: number;
    userAccessLevel?: number;
    /** the AccessLevelEx flags; only bits 8-13 are kept, bits 0-7 come from accessLevel */
    accessLevelEx?: number;
    minimumSamplingInterval?: number;
    historizing?: boolean;
    /** an initial value, or the getter and setter the variable is bound to */
    value?: VariantLike | VariableBinding;
}

export interface StoreAddObjectOptions extends StoreAddNodeOptions {
    eventNotifier?: number;
}

export interface StoreAddMethodOptions extends StoreAddNodeOptions {
    /** what the Method takes: its InputArguments property */
    inputArguments?: ArgumentOptions[];
    /** what it returns: its OutputArguments property */
    outputArguments?: ArgumentOptions[];
}

/**
 * What `instantiate` creates: a node of a type, with the members of the type that the modelling
 * rules ask for.
 */
export interface StoreInstantiateOptions extends StoreAddNodeOptions {
    /** the ObjectType or VariableType to instantiate; required */
    typeDefinition: NodeRef;
    /**
     * the Optional members to include; Mandatory members are always included. A name reaches an
     * Optional member of the type itself, and a dotted path reaches one deeper in the tree
     * ("ServerStatus.SecondsTillShutdown"), as the node objects accept.
     */
    optionals?: string[];
    /** for an instance of a VariableType: taken from the type when not given */
    dataType?: NodeRef;
    valueRank?: number;
    accessLevel?: number;
    userAccessLevel?: number;
    minimumSamplingInterval?: number;
    value?: VariantLike | VariableBinding;
}

/**
 * how deep `instantiate` follows the members of the members. This is a backstop against a runaway
 * model, not a limit on how deep a real one may be: no information model nests types this far, and
 * a type that refers back to itself is already stopped by the path guard in `instantiate`. It is
 * deliberately far above anything a model reaches, because stopping at a depth a model does reach
 * would leave an instance quietly missing its deepest members.
 */
const MAX_INSTANTIATE_DEPTH = 64;

type TypeMember = { node: StoreNodeView; reference: NodeId; rule: NodeId | undefined };

/** the Optional members the caller asked for, level by level: the names of one level, and what is under each */
type OptionalTree = Map<string, OptionalTree>;
const EMPTY_OPTIONALS: OptionalTree = new Map();

/** `["A", "B.C"]` becomes `A -> {}` and `B -> { C -> {} }` */
function optionalTree(paths: string[] | undefined): OptionalTree {
    const root: OptionalTree = new Map();
    for (const path of paths ?? []) {
        let level = root;
        for (const segment of path.split(".")) {
            let next = level.get(segment);
            if (!next) {
                next = new Map();
                level.set(segment, next);
            }
            level = next;
        }
    }
    return root;
}

const HAS_SUBTYPE = resolveNodeId("ns=0;i=45");
const HAS_MODELLING_RULE = resolveNodeId("ns=0;i=37");
const MODELLING_RULE_MANDATORY = resolveNodeId("ns=0;i=78");
const MODELLING_RULE_OPTIONAL = resolveNodeId("ns=0;i=80");
const HAS_COMPONENT = resolveNodeId("ns=0;i=47");
const HAS_PROPERTY = resolveNodeId("ns=0;i=46");
const ORGANIZES = resolveNodeId("ns=0;i=35");
const AGGREGATES = resolveNodeId("ns=0;i=44");
const HAS_TYPE_DEFINITION = resolveNodeId("ns=0;i=40");
const BASE_OBJECT_TYPE = resolveNodeId("ns=0;i=58");
const FOLDER_TYPE = resolveNodeId("ns=0;i=61");
const BASE_DATA_VARIABLE_TYPE = resolveNodeId("ns=0;i=63");
const PROPERTY_TYPE = resolveNodeId("ns=0;i=68");
const ARGUMENT = resolveNodeId("ns=0;i=296");

export class StoreNodeBuilder {
    readonly #space: StoreAddressSpace;
    // the next numeric identifier to try, by namespace
    readonly #nextId = new Map<number, number>();
    // the members of a type, by the index of the type: the answer is the same for every instance.
    // It is dropped whole (and rebuilt on demand) when a member, a subtype or a modelling rule is added
    // or removed on a type, or a node is deleted: a member list can depend on any supertype, so a finer
    // key is not worth it. Any other reference leaves it alone (see #invalidateForReference).
    readonly #membersOf = new Map<number, TypeMember[]>();
    #membersComputed = 0;
    // the nodes an instantiate in progress has made, in the order it made them: what it deletes
    // again when a member cannot be made (see instantiate). Undefined outside one, so an ordinary
    // add records nothing.
    #instantiated: number[] | undefined;

    /** how many member lists were computed rather than read from the memo (see StoreAddressSpace.membersComputed) */
    public get membersComputed(): number {
        return this.#membersComputed;
    }

    constructor(space: StoreAddressSpace) {
        this.#space = space;
    }

    /** forget the member lists of the types; the space calls it where it drops its other derived state */
    public invalidateMembers(): void {
        this.#membersOf.clear();
    }

    public addVariable(options: StoreAddVariableOptions): StoreVariableView {
        const typeDefinition = options.typeDefinition ?? (options.propertyOf ? PROPERTY_TYPE : BASE_DATA_VARIABLE_TYPE);
        const accessLevel = options.accessLevel ?? AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite;
        const index = this.#addNode(
            NodeClass.Variable,
            { ...options, typeDefinition },
            {
                dataType: this.#dataType(options.dataType),
                valueRank: options.valueRank ?? -1,
                accessLevel,
                userAccessLevel: options.userAccessLevel ?? accessLevel,
                accessLevelEx: options.accessLevelEx ?? accessLevel,
                minimumSamplingInterval: options.minimumSamplingInterval,
                historizing: options.historizing
            }
        );
        const view = this.#space.viewOf(index) as StoreVariableView;
        const value = options.value;
        if (value) {
            if (isBinding(value)) view.bindVariable(value);
            else view.setValueFromSource(value);
        }
        return view;
    }

    public addObject(options: StoreAddObjectOptions): StoreNodeView {
        const index = this.#addNode(
            NodeClass.Object,
            { ...options, typeDefinition: options.typeDefinition ?? BASE_OBJECT_TYPE },
            { eventNotifier: options.eventNotifier }
        );
        return this.#space.viewOf(index);
    }

    public addMethod(options: StoreAddMethodOptions): StoreMethodView {
        const index = this.#addNode(NodeClass.Method, { ...options, typeDefinition: undefined }, {});
        const method = this.#space.viewOf(index) as StoreMethodView;
        /**
         * the InputArguments and the OutputArguments of a Method DECLARATION are Mandatory: measured
         * on the node objects, addMethod gives them that rule for every Method of a type, whether
         * the Method itself has a rule or not, and an instance declaration keeps it; the arguments
         * of a Method of a plain instance carry no rule. A Method is a declaration when it carries a
         * modelling rule of its own or when it belongs to a type. The rule is left out of a store
         * that does not hold the Mandatory node at all, which is a store with no namespace 0.
         */
        const mandatory =
            this.#ownModellingRule(options) !== undefined || this.#isTypeNode(this.#aggregateParent(options))
                ? this.#space.findNode(MODELLING_RULE_MANDATORY)
                : null;
        const declare = (name: string, args: ArgumentOptions[] | undefined) => {
            if (!args) return;
            this.addVariable({
                browseName: new QualifiedName({ namespaceIndex: 0, name }),
                namespaceIndex: method.nodeId.namespace,
                propertyOf: method,
                dataType: ARGUMENT,
                valueRank: 1,
                accessLevel: AccessLevelFlag.CurrentRead,
                references: mandatory ? [{ referenceType: HAS_MODELLING_RULE, nodeId: mandatory }] : undefined,
                value: {
                    dataType: DataType.ExtensionObject,
                    arrayType: VariantArrayType.Array,
                    value: args.map((a) => new Argument(a))
                }
            });
        };
        declare("InputArguments", options.inputArguments);
        declare("OutputArguments", options.outputArguments);
        return method;
    }

    /**
     * A node of a type, with the members of the type. The type is an ObjectType (the node is an
     * Object) or a VariableType (the node is a Variable). An abstract type is refused.
     *
     * The members are the children the type and its supertypes aggregate - through HasComponent,
     * HasProperty, or a subtype of Aggregates such as HasAddIn - and each is linked to the instance
     * through the reference its type declares it with.
     * A Mandatory member is always created. An Optional member is created when its browse name is in
     * `optionals`. A member with a placeholder rule (OptionalPlaceholder, MandatoryPlaceholder) or
     * with no rule is not created. A member that a subtype declares again replaces the one of its
     * supertype. Each member is created with the type of its own, and its own members follow in the
     * same way. A dotted name in `optionals` reaches an Optional member deeper in the tree.
     *
     * The store allocates the NodeIds of the members. A Variable member takes its DataType, ValueRank
     * and AccessLevel from the type, and its default value when the type has one. The ArrayDimensions
     * are not copied: the store does not keep them.
     *
     * A Method member has no handler. Call `bindMethod` on it to make it executable.
     */
    public instantiate(options: StoreInstantiateOptions): StoreNodeView {
        const { optionals, typeDefinition: typeRef, ...nodeOptions } = options;
        const type = this.#space.viewOf(this.#required("typeDefinition", typeRef));
        if (type.nodeClass !== NodeClass.ObjectType && type.nodeClass !== NodeClass.VariableType) {
            throw new Error(
                `StoreAddressSpace.instantiate: ${type.nodeId.toString()} is a ${NodeClass[type.nodeClass]}, not an ObjectType or a VariableType`
            );
        }
        if (this.#isAbstract(type)) {
            throw new Error(
                `StoreAddressSpace.instantiate: the type ${type.nodeId.toString()} ${type.browseName.toString()} is abstract`
            );
        }
        // all of it or none of it: a member that cannot be made - an unknown DataType, a nodeId
        // already taken - would otherwise leave an instance with some of its members in the store,
        // which a client can browse and nothing finishes. A nested call records into its own list.
        const outer = this.#instantiated;
        const made: number[] = [];
        this.#instantiated = made;
        try {
            return this.#instantiateTree(type, nodeOptions, optionals);
        } catch (e) {
            this.#rollback(made);
            throw e;
        } finally {
            this.#instantiated = outer;
        }
    }

    /**
     * the nodes of a failed instantiate, deleted again, the newest first: they were made parent
     * before child, so that order takes a child before its parent. It deletes through the address
     * space, as a caller would, so the views, the bindings, the methods and the member memo go with
     * them. A delete that fails itself does not replace the error that started the rollback.
     */
    #rollback(made: number[]): void {
        for (let i = made.length - 1; i >= 0; i--) {
            try {
                this.#space.deleteNode(made[i]);
            } catch {
                // the error of the member that could not be made is what the caller must see
            }
        }
    }

    #instantiateTree(
        type: StoreNodeView,
        nodeOptions: Omit<StoreInstantiateOptions, "typeDefinition" | "optionals">,
        optionals: string[] | undefined
    ): StoreNodeView {
        /**
         * an instance made under a type is an instance DECLARATION of that type, and its members
         * keep the modelling rule the type gave them: a later instantiate of the host type reads
         * those rules to know what to copy, and without them the declaration's members were copied
         * nowhere. Measured on the node objects (topMostParentIsObjectTypeOrVariableType): the
         * members of an instance made with componentOf a type carry the rules, down the whole
         * subtree, and so do those of an instance whose own modelling rule the caller gives,
         * wherever it is put; the members of an instance made under an Object with no rule of its
         * own carry none. It is the immediate aggregating parent that decides, not an ancestor
         * further up: a member made under a member of a type carries no rule there either.
         */
        const copyRules = this.#isTypeNode(this.#aggregateParent(nodeOptions)) || this.#ownModellingRule(nodeOptions) !== undefined;
        let root: StoreNodeView;
        if (type.nodeClass === NodeClass.ObjectType) {
            root = this.addObject({ ...nodeOptions, typeDefinition: type });
        } else {
            const { dataType, valueRank, ...rest } = nodeOptions as Omit<StoreInstantiateOptions, "typeDefinition" | "optionals">;
            root = this.addVariable({
                ...rest,
                typeDefinition: type,
                dataType: dataType ?? (this.#attribute(type, AttributeIds.DataType) as NodeId),
                valueRank: valueRank ?? (this.#attribute(type, AttributeIds.ValueRank) as number | undefined)
            });
        }
        const namespaceIndex = root.nodeId.namespace;
        const requested = optionalTree(optionals);
        /**
         * `declaration` is what the members are read from: the type for the instance itself, and
         * then the member declaration node of each member - NOT the member's own type. A member
         * declares the children it has, and an information model spells them out on the
         * declaration (ServerType's ServerStatus carries CurrentTime, and a Mandatory FolderType
         * member of a companion spec carries the Variables it is there to hold). The node objects
         * clone the declaration with its subtree, so reading the member's type instead dropped
         * every child a member declared for itself.
         */
        const expand = (
            instance: StoreNodeView,
            declaration: StoreNodeView,
            branch: Set<string>,
            depth: number,
            wanted: OptionalTree
        ) => {
            if (depth >= MAX_INSTANTIATE_DEPTH) return;
            const key = declaration.nodeId.toString();
            if (branch.has(key)) return;
            branch.add(key);
            const declared = this.#members(declaration);
            // a member also gets the members of its own TYPE, which is what the node objects give
            // it: measured on T -> M (of type MT), where MT declares a Mandatory X and an Optional
            // Opt that M's declaration does not repeat, the node objects give M the children
            // `Own, X` and, with `M.Opt` in optionals, `Own, X, Opt`.
            const ownType =
                declaration.nodeClass === NodeClass.ObjectType || declaration.nodeClass === NodeClass.VariableType
                    ? undefined
                    : (declaration.typeDefinitionObj ?? undefined);
            const lists = ownType ? [declared, this.#members(ownType)] : [declared];
            // the declaration's version of a name wins, so an information model that respecifies a
            // child wins; the type's version is taken only when the declaration's was NOT created -
            // a child the declaration repeats without a modelling rule, or as an Optional nobody
            // asked for, still comes from the type, as it does on the node objects. Taking the name
            // out before the rule filter dropped it instead.
            const made = new Set<string>();
            for (const list of lists) {
                for (const member of list) {
                    const name = member.node.browseName.name ?? "";
                    if (made.has(name)) continue;
                    const deeper = wanted.get(name);
                    if (member.rule && sameNodeId(member.rule, MODELLING_RULE_OPTIONAL)) {
                        // an Optional member is taken when the caller asked for it, at this level of
                        // the tree: the node objects descend their optionals map the same way
                        if (!deeper) continue;
                    } else if (!(member.rule && sameNodeId(member.rule, MODELLING_RULE_MANDATORY))) {
                        continue;
                    }
                    made.add(name);
                    const child = this.#copyMember(
                        member.node,
                        member.reference,
                        instance,
                        namespaceIndex,
                        copyRules ? member.rule : undefined
                    );
                    if (member.node.nodeClass !== NodeClass.Method) {
                        // not below a Method: its InputArguments and OutputArguments are Properties
                        // of the declaration, and #copyMember has already had addMethod make them.
                        // Reading them as members too made a second pair under the Method.
                        expand(child, member.node, branch, depth + 1, deeper ?? EMPTY_OPTIONALS);
                    }
                }
            }
            branch.delete(key);
        };
        expand(root, type, new Set(), 0, requested);
        return root;
    }

    #attribute(node: StoreNodeView, attributeId: AttributeIds): unknown {
        return node.readAttribute(null, attributeId).value.value;
    }

    #isAbstract(type: StoreNodeView): boolean {
        return this.#attribute(type, AttributeIds.IsAbstract) === true;
    }

    /**
     * the members of a type and of its supertypes, the base type first; a member declared again
     * replaces the first one. It answers for a member declaration node too, which has no supertype:
     * the chain is then the node itself, and the members are the children it declares.
     */
    #members(type: StoreNodeView): TypeMember[] {
        const cached = this.#membersOf.get(type.index);
        if (cached) return cached;
        this.#membersComputed += 1;
        const chain: StoreNodeView[] = [];
        const seen = new Set<number>();
        for (let t: StoreNodeView | undefined = type; t && !seen.has(t.index); ) {
            seen.add(t.index);
            chain.unshift(t);
            t = t.findReferences(HAS_SUBTYPE, false)[0]?.node;
        }
        const byName = new Map<string, TypeMember>();
        for (const t of chain) {
            for (const r of t.allReferences()) {
                if (!r.isForward) continue;
                if (!this.#aggregates(r.referenceType)) continue;
                const node = r.node;
                // the one reference of the rule, not every reference of the member
                const rule = node.findReferences(HAS_MODELLING_RULE, true)[0]?.nodeId;
                byName.set(node.browseName.toString(), { node, reference: r.referenceType, rule });
            }
        }
        const members = [...byName.values()];
        this.#membersOf.set(type.index, members);
        return members;
    }

    /**
     * true when a type declares a member through this reference. The node objects read the members
     * of a type with findReferencesEx("Aggregates"), which is Aggregates AND every subtype of it,
     * so a member attached with HasAddIn - how the Machinery companion specs attach Identification
     * to MachineToolType - is a member here too. HasComponent and HasProperty answer without the
     * reference type hierarchy, so a store holding no ReferenceType node of namespace 0 keeps
     * answering as it did.
     */
    #aggregates(referenceType: NodeId): boolean {
        return (
            sameNodeId(referenceType, HAS_COMPONENT) ||
            sameNodeId(referenceType, HAS_PROPERTY) ||
            this.#isSubtypeOfReference(referenceType, AGGREGATES)
        );
    }

    /** which of the two aggregating options names the parent of a member linked through `referenceType` */
    #aggregationKind(referenceType: NodeId): "componentOf" | "propertyOf" {
        return sameNodeId(referenceType, HAS_PROPERTY) || this.#isSubtypeOfReference(referenceType, HAS_PROPERTY)
            ? "propertyOf"
            : "componentOf";
    }

    /**
     * the modelling rule an add writes for the new node itself, undefined when it writes none. The
     * compact add has no `modellingRule` option: a HasModellingRule in `references` is how a caller
     * says that the node it is adding is a declaration.
     */
    #ownModellingRule(options: StoreAddNodeOptions): NodeId | undefined {
        for (const r of options.references ?? []) {
            if (r.isForward !== false && sameNodeId(resolveNodeId(r.referenceType), HAS_MODELLING_RULE)) {
                return resolveNodeId(this.#space.store.nodes.nodeId(this.#required("references[].nodeId", r.nodeId)));
            }
        }
        return undefined;
    }

    /** true when a node added under this parent is a declaration: its parent is a type */
    #isTypeNode(parent: number | undefined): boolean {
        if (parent === undefined) return false;
        const nodeClass = this.#space.store.nodes.nodeClass(parent);
        return nodeClass === NodeClass.ObjectType || nodeClass === NodeClass.VariableType;
    }

    /**
     * the node an add names as the aggregating parent of the new node: the `componentOf` or
     * `propertyOf` option, or an inverse aggregating reference in `references`, which is the same
     * order the node objects read it in (findAggregateParentInReferences). Undefined when the add
     * names none - a loose node, or one only organized by a folder.
     */
    #aggregateParent(options: StoreAddNodeOptions): number | undefined {
        const direct = this.#optional("componentOf", options.componentOf) ?? this.#optional("propertyOf", options.propertyOf);
        if (direct !== undefined) return direct;
        for (const r of options.references ?? []) {
            if (r.isForward === false && this.#aggregates(resolveNodeId(r.referenceType))) {
                return this.#required("references[].nodeId", r.nodeId);
            }
        }
        return undefined;
    }

    /** true when `referenceType` is `base` itself or one of its subtypes */
    #isSubtypeOfReference(referenceType: NodeId, base: NodeId): boolean {
        const store = this.#space.store;
        return this.#space.browser.hierarchy.isSubtypeOf(
            store.referenceTypeOrdinal(referenceType),
            store.referenceTypeOrdinal(base)
        );
    }

    /**
     * the member was linked with the base reference that `componentOf` or `propertyOf` writes, and
     * the type declares it with a subtype of that reference (HasAddIn, HasOrderedComponent): the
     * instance keeps the subtype, which is what the node objects clone. Both ends move, and the two
     * nodes do not change, so what `onLink` reported when the node was added stays true, and the
     * member list of the parent went with the base link that this one replaces.
     */
    #relinkThroughSubtype(parent: StoreNodeView, child: StoreNodeView, reference: NodeId, base: NodeId): void {
        if (sameNodeId(reference, base)) return;
        const store = this.#space.store;
        store.unlink(parent.index, base, true, child.index);
        store.link(parent.index, reference, true, child.index);
    }

    /**
     * a member of a type made again under `parent`, with what the type says of it. `rule` is the
     * modelling rule to give the copy, which only an instance declaration gets (see #instantiateTree).
     */
    #copyMember(
        member: StoreNodeView,
        reference: NodeId,
        parent: StoreNodeView,
        namespaceIndex: number,
        rule: NodeId | undefined
    ): StoreNodeView {
        const kind = this.#aggregationKind(reference);
        // OPC 10000-3 6.4.2: the copy takes the RolePermissions and AccessRestrictions of the declaration
        const nodes = this.#space.store.nodes;
        const rolePermissions = nodes.rolePermissions(member.index);
        const common = {
            browseName: member.browseName,
            namespaceIndex,
            displayName: member.displayName[0],
            description: member.description,
            [kind]: parent,
            references: rule ? [{ referenceType: HAS_MODELLING_RULE, nodeId: rule }] : undefined,
            rolePermissions: rolePermissions
                ? rolePermissions.map((r) => ({ roleId: r.roleId, permissions: r.permissions }))
                : undefined,
            accessRestrictions: nodes.accessRestrictions(member.index)
        };
        const typeDefinition = member.typeDefinitionObj ?? undefined;
        const create = (): StoreNodeView => {
            switch (member.nodeClass) {
                case NodeClass.Variable: {
                    const value = (member as StoreVariableView).readValue();
                    return this.addVariable({
                        ...common,
                        typeDefinition,
                        dataType: this.#attribute(member, AttributeIds.DataType) as NodeId,
                        valueRank: this.#attribute(member, AttributeIds.ValueRank) as number,
                        accessLevel: this.#attribute(member, AttributeIds.AccessLevel) as number,
                        userAccessLevel: this.#attribute(member, AttributeIds.UserAccessLevel) as number,
                        accessLevelEx: this.#attribute(member, AttributeIds.AccessLevelEx) as number,
                        value: value.statusCode.isGoodish() ? value.value : undefined
                    });
                }
                case NodeClass.Method: {
                    const argumentsOf = (name: string): ArgumentOptions[] | undefined => {
                        const holder = member.getPropertyByName(name, 0);
                        const list = holder ? (this.#attribute(holder, AttributeIds.Value) as ArgumentOptions[] | null) : null;
                        return list ?? undefined;
                    };
                    return this.addMethod({
                        ...common,
                        inputArguments: argumentsOf("InputArguments"),
                        outputArguments: argumentsOf("OutputArguments")
                    });
                }
                default:
                    return this.addObject({ ...common, typeDefinition });
            }
        };
        const child = create();
        this.#relinkThroughSubtype(parent, child, reference, kind === "propertyOf" ? HAS_PROPERTY : HAS_COMPONENT);
        return child;
    }

    public addFolder(parent: NodeRef, options: StoreAddNodeOptions | string): StoreNodeView {
        const o = typeof options === "string" ? { browseName: options } : options;
        return this.addObject({ ...o, organizedBy: parent, typeDefinition: o.typeDefinition ?? FOLDER_TYPE });
    }

    /** a reference between two existing nodes; false when it is there already */
    public addReference(source: NodeRef, referenceType: NodeIdLike, target: NodeRef, forward = true): boolean {
        const from = this.#index(source);
        const to = this.#index(target);
        const type = resolveNodeId(referenceType);
        const added = this.#space.store.link(from, type, forward, to);
        if (added) this.#invalidateForReference(type, forward ? from : to);
        this.#afterReferenceChange(type);
        if (added) this.#space.onLink?.(from, to);
        return added;
    }

    public removeReference(source: NodeRef, referenceType: NodeIdLike, target: NodeRef, forward = true): boolean {
        const from = this.#index(source);
        const to = this.#index(target);
        const type = resolveNodeId(referenceType);
        const removed = this.#space.store.unlink(from, type, forward, to);
        if (removed) this.#invalidateForReference(type, forward ? from : to);
        this.#afterReferenceChange(type);
        return removed;
    }

    /** the index of the node a caller named by view or NodeId; an unknown one is an error */
    public indexOf(ref: NodeRef): number {
        return this.#index(ref);
    }

    #addNode(nodeClass: NodeClass, options: StoreAddNodeOptions, extra: Partial<NodeRecord>): number {
        const space = this.#space;
        const store = space.store;
        const namespace = options.namespaceIndex ?? this.#defaultNamespace();
        const nodeId = options.nodeId ? resolveNodeId(options.nodeId) : this.#allocate(namespace);
        const browseName = coerceBrowseName(options.browseName, namespace);
        const displayName = textOf(options.displayName);
        // every node it names is resolved before the node is added: an unknown or null reference
        // throws without leaving a node behind
        const componentOf = this.#optional("componentOf", options.componentOf);
        const propertyOf = this.#optional("propertyOf", options.propertyOf);
        const organizedBy = this.#optional("organizedBy", options.organizedBy);
        const typeDefinition = this.#optional("typeDefinition", options.typeDefinition);
        const references = (options.references ?? []).map((r) => ({
            referenceType: resolveNodeId(r.referenceType),
            forward: r.isForward ?? true,
            target: this.#required("references[].nodeId", r.nodeId)
        }));
        // the parent the object namespace declares: the aggregating one
        const parent = componentOf ?? propertyOf;
        const index = store.addNode({
            nodeId,
            nodeClass,
            browseName: browseName.name ?? "",
            browseNameNamespace: browseName.namespaceIndex,
            displayName: displayName && displayName !== browseName.name ? displayName : null,
            description: textOf(options.description) ?? null,
            parent,
            typeDefinition,
            accessRestrictions: options.accessRestrictions,
            rolePermissions: options.rolePermissions,
            ...extra
        });
        // before the references: a node whose own links throw is one of the nodes to delete again
        this.#instantiated?.push(index);
        /**
         * a reference of the new node, both ends written. It drops what the memo holds for the node
         * the reference changes, through the same call `addReference` makes: a reference written at
         * creation and the same one added afterwards cannot disagree. A HasSubtype among them clears
         * the whole memo, as it does for `addReference`. So does a HasModellingRule, EXCEPT the rule
         * of the node being created: the only list that can hold that rule is the one of its
         * parent, and the aggregating link of this same add drops it already - without that, an
         * instance declaration would clear the whole memo once per member it copies. Inside
         * `instantiate` the memo is not empty: the aggregating link of a member drops the one entry
         * of its parent, as before, and the HasTypeDefinition beside it costs one hierarchy test.
         */
        const link = (source: number, referenceType: NodeId, forward: boolean, target: number) => {
            store.link(source, referenceType, forward, target);
            space.onLink?.(source, target);
            if (forward && source === index && sameNodeId(referenceType, HAS_MODELLING_RULE)) return;
            this.#invalidateForReference(referenceType, forward ? source : target);
        };
        if (typeDefinition !== undefined) link(index, HAS_TYPE_DEFINITION, true, typeDefinition);
        if (componentOf !== undefined) link(componentOf, HAS_COMPONENT, true, index);
        if (propertyOf !== undefined) link(propertyOf, HAS_PROPERTY, true, index);
        if (organizedBy !== undefined) link(organizedBy, ORGANIZES, true, index);
        for (const r of references) {
            link(index, r.referenceType, r.forward, r.target);
        }
        if (nodeClass === NodeClass.ReferenceType) {
            space.browser.refresh();
        } else if (nodeClass === NodeClass.DataType) {
            space.dataTypes.invalidate();
        }
        space.permissions.invalidate();
        return index;
    }

    /**
     * a member added to or removed from `parent`: the member list of a type is also the list of its
     * subtypes, so the whole memo goes; of anything else it is that one node's list, which is also
     * memoised since a member declaration is read the same way (see #members). Deleting one entry is
     * what keeps `instantiate` from clearing the memo while it adds its own children.
     */
    #invalidateMembersOf(parent: number): void {
        if (this.#membersOf.size === 0) return;
        const parentClass = this.#space.store.nodes.nodeClass(parent);
        if (parentClass === NodeClass.ObjectType || parentClass === NodeClass.VariableType) {
            this.#membersOf.clear();
        } else {
            this.#membersOf.delete(parent);
        }
    }

    /**
     * a reference was added or removed: only the reference types #members reads can change what
     * it answers. HasSubtype (the chain it walks up) and HasModellingRule (a rule cached in some
     * parent's list) are rare and shape-changing, so they clear the memo; an aggregating reference
     * changes the list of its source node (the target for an inverse one) and is handled like a node
     * added there - the same predicate as #members, so the two cannot drift apart. Any other type, an
     * Organizes between two instances for one, changes nothing it reads.
     */
    #invalidateForReference(referenceType: NodeId, parent: number): void {
        if (this.#membersOf.size === 0) return;
        if (sameNodeId(referenceType, HAS_SUBTYPE) || sameNodeId(referenceType, HAS_MODELLING_RULE)) {
            this.#membersOf.clear();
        } else if (this.#aggregates(referenceType)) {
            this.#invalidateMembersOf(parent);
        }
    }

    #afterReferenceChange(referenceType: NodeId): void {
        // a HasSubtype changes what "include subtypes" means for reference types, and what a
        // DataType resolves to
        if (sameNodeId(referenceType, HAS_SUBTYPE)) {
            this.#space.browser.refresh();
            this.#space.dataTypes.invalidate();
        }
    }

    /** the index of an option's node, undefined when the option is not given; null is an error */
    #optional(option: string, ref: NodeRef | undefined): number | undefined {
        return ref === undefined ? undefined : this.#required(option, ref);
    }

    #required(option: string, ref: NodeRef): number {
        if (ref === null) {
            throw new Error(`StoreAddressSpace: ${option} is null (did findNode() find nothing?)`);
        }
        return this.#index(ref);
    }

    #index(ref: NodeRef): number {
        if (ref === null) {
            throw new Error("StoreAddressSpace: a node reference is null (did findNode() find nothing?)");
        }
        if (typeof ref === "object" && "index" in ref && typeof (ref as StoreNodeView).index === "number") {
            const view = ref as StoreNodeView;
            // a held view of a deleted node — or of an index a new node has reused — must not
            // attach anything to the replacement (componentOf, typeDefinition, references, ...);
            // the nodeId is not resolved: read lazily, it may already name the replacement
            if (typeof view.isDisposed === "function" && view.isDisposed()) {
                throw new Error(`StoreAddressSpace: this view's node was deleted (index ${view.index})`);
            }
            return view.index;
        }
        const nodeId = resolveNodeId(ref as NodeIdLike);
        const index = this.#space.store.find(nodeId);
        if (index === -1) {
            throw new Error(`StoreAddressSpace: no node ${nodeId.toString()}`);
        }
        return index;
    }

    #dataType(ref: NodeRef): number {
        if (typeof ref === "string" && !ref.includes("=")) {
            const builtIn = DataType[ref as keyof typeof DataType];
            if (typeof builtIn === "number") {
                return this.#index(makeNumeric(builtIn, 0));
            }
        }
        return this.#index(ref);
    }

    #defaultNamespace(): number {
        const n = this.#space.namespaceUris.length;
        if (n < 2) {
            throw new Error("StoreAddressSpace: register a namespace before adding nodes to it");
        }
        return n - 1;
    }

    #allocate(namespace: number): NodeId {
        const store = this.#space.store;
        let id = this.#nextId.get(namespace) ?? 1000;
        let nodeId = makeNumeric(id, namespace);
        while (store.find(nodeId) !== -1) {
            nodeId = makeNumeric(++id, namespace);
        }
        this.#nextId.set(namespace, id + 1);
        return nodeId;
    }
}

function makeNumeric(value: number, namespace: number): NodeId {
    return new NodeId(NodeIdType.NUMERIC, value, namespace);
}

function coerceBrowseName(name: QualifiedNameLike, namespace: number): QualifiedName {
    if (name instanceof QualifiedName) return name;
    if (typeof name === "string") {
        const colon = name.indexOf(":");
        if (colon > 0) {
            const prefix = parseInt(name.slice(0, colon), 10);
            if (!Number.isNaN(prefix)) return new QualifiedName({ namespaceIndex: prefix, name: name.slice(colon + 1) });
        }
        return new QualifiedName({ namespaceIndex: namespace, name });
    }
    return new QualifiedName(name);
}

function textOf(text: LocalizedTextLike | undefined): string | undefined {
    if (text === undefined || text === null) return undefined;
    return typeof text === "string" ? text : (text.text ?? undefined);
}

function isBinding(value: VariantLike | VariableBinding): value is VariableBinding {
    const v = value as VariableBinding;
    return (
        typeof v.get === "function" ||
        typeof v.set === "function" ||
        typeof v.timestampedGet === "function" ||
        typeof v.timestamped_get === "function" ||
        typeof v.refreshFunc === "function"
    );
}
