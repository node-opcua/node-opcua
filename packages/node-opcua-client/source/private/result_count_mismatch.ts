/**
 * @module node-opcua-client-private
 */

/** the error for a response that does not carry one result per operation of the request */
export function resultCountMismatch(service: string, expected: number, actual: number): Error {
    return new Error(`${service}: the response has ${actual} result(s) for ${expected} operation(s) (BadUnknownResponse)`);
}
