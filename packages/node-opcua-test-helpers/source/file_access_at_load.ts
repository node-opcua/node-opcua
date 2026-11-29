import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** one synchronous file system call that the code of a module made while it loaded */
export interface FileAccessAtLoad {
    /** the `fs` function, for example `readFileSync` */
    call: string;
    /** the path it was called with */
    path: string;
    /** the stack frame of the caller */
    from: string;
}

// Runs in a fresh node process: a module loads one time for each process, so the load of a
// module that the test process holds already cannot be observed again.
//
// It wraps the synchronous functions of `fs`, imports the module, and prints the calls whose
// direct caller is module code. The loader of node also calls `fs`, to read the modules; its
// direct caller is a `node:` frame, and that call is not kept.
const probe = `
import fs from "node:fs";
const calls = [];
const names = ["readFileSync", "existsSync", "statSync", "lstatSync", "readdirSync", "realpathSync", "openSync", "accessSync"];
for (const name of names) {
    const original = fs[name];
    fs[name] = function (file, ...rest) {
        const caller = new Error().stack.split("\\n")[2] ?? "";
        if (!caller.includes("node:")) calls.push({ call: name, path: String(file), from: caller.trim() });
        return original.call(this, file, ...rest);
    };
}
await import(process.argv[1]);
process.stdout.write("\\n@@calls@@" + JSON.stringify(calls));
process.exit(0);
`;

/**
 * Load a module in a fresh node process and return the synchronous file system calls that
 * module code made during the load.
 *
 * A module that reads a file beside itself when it loads cannot go into an application
 * bundled into one file: the bundle has no such folder. The result must be empty for a module
 * that an application imports.
 *
 * @param moduleFile the absolute path of the compiled module to load
 */
export function fileAccessAtLoad(moduleFile: string): FileAccessAtLoad[] {
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", probe, pathToFileURL(moduleFile).href], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
    });
    const marker = "@@calls@@";
    const at = output.lastIndexOf(marker);
    if (at < 0) {
        throw new Error(`the load probe of ${moduleFile} printed no result:\n${output}`);
    }
    return JSON.parse(output.slice(at + marker.length)) as FileAccessAtLoad[];
}
