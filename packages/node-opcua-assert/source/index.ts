/***
 * @module node-opcua-assert
 */
import chalk from "chalk";

const displayAssert = typeof process === "object" ? !!process.env.DISPLAY_ASSERT : false;

type func = (...args: unknown[]) => unknown;

export function assert(cond: boolean | unknown | null | undefined | func, message?: string): void {
    if (!cond) {
        const err = new Error(message);
        /* c8 ignore start */
        if (displayAssert) {
            console.log(chalk.whiteBright.bgRed("-----------------------------------------------------------"));
            console.log(chalk.whiteBright.bgRed(message ?? ""));
            console.log(chalk.whiteBright.bgRed("-----------------------------------------------------------"));
        }
        /* c8 ignore stop */
        throw err;
    }
}
export default assert;

export function renderError(err: unknown): Error {
    return err as Error;
}
