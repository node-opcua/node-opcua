/**
 * Where the images of the conformance-testing address space are read from.
 */
import path from "node:path";

const here = import.meta.dirname;

let dataFolder: string | undefined;

/**
 * Tell the package where its `data` folder is (`tux.png`, `image.bmp`, `gif-anime.gif`, `tiger.jpg`).
 *
 * The default is the `data` folder of this package, found from the location of this module.
 * An application bundled into one file has no such location: it copies the folder where it
 * wants and gives the path here, before it builds the address space. `undefined` restores
 * the default.
 */
export function setConformanceTestingDataFolder(folder: string | undefined): void {
    dataFolder = folder;
}

/** the folder the images are read from; nothing is read until an image is needed */
export function conformanceTestingDataFolder(): string {
    return dataFolder ?? path.join(here, "../../data");
}
