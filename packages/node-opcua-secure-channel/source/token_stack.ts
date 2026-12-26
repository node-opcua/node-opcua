import chalk from "chalk";
import { assert } from "node-opcua-assert";
import type { DateTime } from "node-opcua-basic-types";
import type { DerivedKeys } from "node-opcua-crypto/web";
import { checkDebugFlag, make_debugLog, make_warningLog } from "node-opcua-debug";
import type { DerivedKeys1 } from "./security_policy.js";

const debugLog = make_debugLog("TOKEN");
const doDebug = checkDebugFlag("TOKEN");
const _warningLog = make_warningLog("TOKEN");

export interface ISecurityToken {
    tokenId: number;
    createdAt: DateTime;
    revisedLifetime: number;
    channelId: number;
}

export interface SecurityTokenAndDerivedKeys {
    securityToken: ISecurityToken;
    // derivedKeys might not be defined if security mode is none
    derivedKeys: DerivedKeys1 | null;
}

interface TokenEntry extends SecurityTokenAndDerivedKeys {
    /**
     * The end of the revised lifetime, and the time after which the token is refused (25% later).
     * They are on the monotonic clock, from the time the token is pushed: a step of the wall
     * clock (NTP, resume of a virtual machine) must not end a token. `createdAt` stays for display.
     */
    end: number;
    deadline: number;
}

function hasTokenReallyExpired(entry: TokenEntry): boolean {
    return performance.now() > entry.deadline;
}

export interface IDerivedKeyProvider {
    getDerivedKey(tokenId: number): DerivedKeys | null;
}
export class TokenStack {
    #tokenStack: TokenEntry[] = [];

    #clientKeyProvider: IDerivedKeyProvider;
    #serverKeyProvider: IDerivedKeyProvider;

    private id: number = 0;
    constructor(channelId: number) {
        this.id = channelId;
        this.#clientKeyProvider = {
            getDerivedKey: (tokenId: number): DerivedKeys | null => {
                const d = this.getTokenDerivedKeys(tokenId);
                if (!d) return null;
                return d.derivedClientKeys;
            }
        };
        this.#serverKeyProvider = {
            getDerivedKey: (tokenId: number): DerivedKeys | null => {
                const d = this.getTokenDerivedKeys(tokenId);
                if (!d) return null;
                return d.derivedServerKeys;
            }
        };
    }
    public serverKeyProvider(): IDerivedKeyProvider {
        return this.#serverKeyProvider;
    }
    public clientKeyProvider(): IDerivedKeyProvider {
        return this.#clientKeyProvider;
    }
    public pushNewToken(securityToken: ISecurityToken, derivedKeys: DerivedKeys1 | null): void {
        this.removeOldTokens();

        // TODO: make sure this list doesn't grow indefinitely
        const _tokenStack = this.#tokenStack;
        assert(_tokenStack.length === 0 || _tokenStack[0].securityToken.tokenId !== securityToken.tokenId);
        _tokenStack.push({
            derivedKeys,
            securityToken,
            end: performance.now() + securityToken.revisedLifetime,
            deadline: performance.now() + securityToken.revisedLifetime * 1.25
        });
        /* c8 ignore start */
        if (doDebug) {
            debugLog("id=", this.id, chalk.cyan("Pushing new token with id "), securityToken.tokenId, this.tokenIds());
        }
        /* c8 ignore stop */
    }
    private tokenIds() {
        return this.#tokenStack.map((a) => a.securityToken.tokenId);
    }
    public getToken(tokenId: number): ISecurityToken | null {
        const token = this.#tokenStack.find((a) => a.securityToken.tokenId === tokenId);
        if (!token) return null;
        return token.securityToken;
    }
    /**
     * The end of the revised lifetime of a token, on the monotonic clock, stamped when the token
     * was pushed. Immune to any adjustment of the wall clock of this machine (NTP step, manual
     * change, time zone), and to a server that refreshes the creation date of a token it repeats.
     * Stamped at push time, so it is late for a token that the server delivered late: callers
     * combine it with the estimate from the server's own clock and take the earlier of the two.
     * Returns null when the token is unknown.
     */
    public getTokenEnd(tokenId: number): number | null {
        const token = this.#tokenStack.find((a) => a.securityToken.tokenId === tokenId);
        return token ? token.end : null;
    }
    public getTokenDerivedKeys(tokenId: number): DerivedKeys1 | null {
        const token = this.#tokenStack.find((a) => a.securityToken.tokenId === tokenId);
        if (!token) return null;

        if (hasTokenReallyExpired(token)) {
            return null;
        }
        return token.derivedKeys;
    }

    /**
     * Chooses the token whose keys secure a response, and so the token id the header of the
     * response names. The choice follows the two rules of the specification:
     *  - OPC 10000-4, 5.6.2.1 and OPC 10000-6, 6.7.4: the server uses the existing token until it
     *    expires (the end of its revised lifetime, 100%), or until it receives a message from the
     *    client secured with the new token. The client reads a response with the keys of the token
     *    that the header names.
     *  - OPC 10000-6, 6.7.4: a receiver accepts a message secured with an expired token for up to
     *    25% of the lifetime, to cover network delays. This is the case of a response that was
     *    sent with a token while the client dropped it.
     *
     * In order:
     *  a. the newest token the client has used, if it has not expired;
     *  b. the token of the request, if it has not expired;
     *  c. the newest token that has not expired (the one made at the 75% renewal);
     *  d. the token of the request, if it is within the 25% after its expiry;
     *  e. none.
     */
    public chooseTokenForSending(
        requestTokenId: number,
        newestTokenIdOfClient: number
    ): { tokenId: number; derivedKeys: DerivedKeys1 } | null {
        const now = performance.now();
        const pick = (entry: TokenEntry | undefined, graceDeadline: boolean) => {
            if (!entry?.derivedKeys) return null;
            const limit = graceDeadline ? entry.deadline : entry.end;
            if (now > limit) return null;
            return { tokenId: entry.securityToken.tokenId, derivedKeys: entry.derivedKeys };
        };
        const byId = (id: number) => this.#tokenStack.find((a) => a.securityToken.tokenId === id);

        const a = pick(byId(newestTokenIdOfClient), false);
        if (a) return a;
        const b = pick(byId(requestTokenId), false);
        if (b) return b;
        for (let i = this.#tokenStack.length - 1; i >= 0; i--) {
            const c = pick(this.#tokenStack[i], false);
            if (c) return c;
        }
        return pick(byId(requestTokenId), true);
    }

    public removeOldTokens() {
        // remove all expired tokens
        this.#tokenStack = this.#tokenStack.filter((token) => !hasTokenReallyExpired(token));
    }
}
