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

/** the time after which a token is refused: 25% after the end of its revised lifetime */
function tokenDeadline(token: ISecurityToken): number {
    return (token.createdAt?.getTime() ?? 0) + token.revisedLifetime * 1.25;
}

interface TokenEntry extends SecurityTokenAndDerivedKeys {
    /** tokenDeadline, computed once: the keys of every chunk are looked up, and Date objects add up */
    deadline: number;
}

function hasTokenReallyExpired(entry: TokenEntry): boolean {
    return Date.now() > entry.deadline;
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
            deadline: tokenDeadline(securityToken)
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
    public getTokenDerivedKeys(tokenId: number): DerivedKeys1 | null {
        const token = this.#tokenStack.find((a) => a.securityToken.tokenId === tokenId);
        if (!token) return null;

        if (hasTokenReallyExpired(token)) {
            return null;
        }
        return token.derivedKeys;
    }

    /**
     * Returns the derived keys for the most recent (newest) token
     * that has not "really expired".
     *
     * This is used as a fallback when the tokenId from the original
     * request has expired: as per OPC UA Part 6 §6.7.3, the server
     * should use the current active token to secure outgoing messages.
     */
    public getLatestTokenDerivedKeys(): { tokenId: number; derivedKeys: DerivedKeys1 } | null {
        // Walk backwards — newest tokens are at the end
        for (let i = this.#tokenStack.length - 1; i >= 0; i--) {
            const entry = this.#tokenStack[i];
            if (!hasTokenReallyExpired(entry) && entry.derivedKeys) {
                return {
                    tokenId: entry.securityToken.tokenId,
                    derivedKeys: entry.derivedKeys
                };
            }
        }
        return null;
    }

    public removeOldTokens() {
        // remove all expired tokens
        this.#tokenStack = this.#tokenStack.filter((token) => !hasTokenReallyExpired(token));
    }
}
