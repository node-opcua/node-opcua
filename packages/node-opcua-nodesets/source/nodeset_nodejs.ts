import fs from "node:fs";
import path from "node:path";
import { type NodesetMeta, type NodesetName, nodesetCatalog } from "./nodeset_catalog.js";

const here = import.meta.dirname;

let configuredNodesetsFolder: string | undefined;

/**
 * Tell the package where the folder of the NodeSet2 files is.
 *
 * The default is the `nodesets` folder of this package, found from the location of this
 * module. An application bundled into one file has no such location: it copies the folder
 * where it wants and gives the path here. The environment variable `NODE_OPCUA_NODESETS_DIR`
 * does the same with no code; a folder set here wins over it. `undefined` removes the setting.
 *
 * The folder is used when a file name is asked for (`nodesets.standard`,
 * `constructNodesetFilename(...)`), so it can be set at any time before that.
 */
export function setNodesetsFolder(folder: string | undefined): void {
    configuredNodesetsFolder = folder;
}

/** the folder given with {@link setNodesetsFolder} or `NODE_OPCUA_NODESETS_DIR`, if any */
export function getNodesetsFolder(): string | undefined {
    return configuredNodesetsFolder ?? (process.env.NODE_OPCUA_NODESETS_DIR || undefined);
}

/**
 * the path of a NodeSet2 file of the catalog
 *
 * Looked for, in this order: in the configured folder ({@link setNodesetsFolder}, then
 * `NODE_OPCUA_NODESETS_DIR`), in the `nodesets` folder of this package, in a `nodesets` folder
 * beside the script that node runs, in a `nodesets` folder of the working directory.
 */
export function constructNodesetFilename(filename: string) {
    const configured = getNodesetsFolder();
    if (configured) {
        const configuredFile = path.join(configured, filename);
        if (fs.existsSync(configuredFile)) {
            return configuredFile;
        }
    }
    const dirname = here;
    let file = path.join(dirname, "../nodesets", filename);
    if (!fs.existsSync(file)) {
        if (!process.argv[1]) {
            throw new Error(
                `cannot find file ${file}\nPlease make sure that nodeset can be found in ${path.join(dirname, "../nodesets")}`
            );
        }
        // let's find alternate places where to find the nodeset folder
        let appFolder = path.dirname(process.argv[1]);
        file = path.join(appFolder, "nodesets", filename);
        if (!fs.existsSync(file)) {
            appFolder = process.cwd();
            file = path.join(appFolder, "nodesets", filename);
        }
    }
    return file;
}

/**
 * A record whose values are computed when they are read. Loading this module then touches no
 * file, and a folder set with {@link setNodesetsFolder} after the import is still used. A
 * value that the caller assigns replaces the computed one.
 */
function lazyRecord<T extends object>(target: T, key: string, compute: () => string): void {
    Object.defineProperty(target, key, {
        enumerable: true,
        configurable: true,
        get: compute,
        set(this: T, value: string) {
            // `this`, not `target`: an assignment to a copy of the record must not change the original
            Object.defineProperty(this, key, { enumerable: true, configurable: true, writable: true, value });
        }
    });
}

// Note: The ordering of these items is not arbitrary since we map this to generate nodesets export.
//       First, we want to ensure that any dependencies of a nodeset are loaded first (precede it in the array).
//       Second, we want to preserve the historical order since this will affect the namespace indices generated
//       when converting to TypeScript. (Not necessarily crucial but would otherwise generate noise in git diffs.)
//       (This order was taken from packages/node-opcua-convert-nodeset-to-javascript/source/main.ts)
//
//       The array after the namespace URI captures the RequiredModels from the NodeSet2.xml for reference.
//       These are not actually used by the program (or exposed as API) but can be helpful for humans checking
//       the order of the items in this list.
//       All nodesets other than "standard" are assumed to depend on "standard" being loaded first, so NodesetName.standard is omitted.
//       By ensuring that dependencies are listed first, one can safely pass a mapping of this entire array
//       as OPCUAServerOptions.nodeset_filename (e.g. when constructing `new OPCUAServer(...)`) without
//       causing an error due to ordering.

export const nodesets = nodesetCatalog.reduce(
    (nodesetMap, meta) => {
        lazyRecord(nodesetMap, meta.name, () => constructNodesetFilename(meta.xmlFile));
        return nodesetMap;
    },
    <Record<NodesetName, string>>{}
);

/** the image file that sits next to a catalog NodeSet2 file: <name>.ndjson.gz */
export function constructNodesetImageFilename(xmlFile: string): string {
    return xmlFile.replace(/.xml$/i, ".ndjson.gz");
}

/**
 * the precompiled images of the catalog, one per nodeset, next to the XML files. The loader
 * picks them up by itself when given the XML paths; this map is for a deployment that ships
 * or loads the images alone.
 */
export const nodesetImages = nodesetCatalog.reduce(
    (imageMap, meta) => {
        lazyRecord(imageMap, meta.name, () => constructNodesetImageFilename(nodesets[meta.name]));
        return imageMap;
    },
    <Record<NodesetName, string>>{}
);

export interface NodeSetMetaSummary {
    packageName: string;
    uri: string;
    xmlFile: string;
}
export function makeNodeSetEntry(meta: NodesetMeta): NodeSetMetaSummary {
    const entry = { packageName: `node-opcua-nodeset-${meta.packageName}`, uri: meta.uri } as NodeSetMetaSummary;
    lazyRecord(entry, "xmlFile", () => constructNodesetFilename(meta.xmlFile));
    return entry;
}
export const allNodesetMeta: NodeSetMetaSummary[] = nodesetCatalog.map(makeNodeSetEntry);
