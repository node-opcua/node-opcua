/**
 * The rule of check-release-checkout: is this checkout fit to make a release?
 *
 * The state of the checkout is given, not read, so that the rule is tested without git.
 */

export const RELEASE_BRANCH = "master";
export const REMOTE = "origin";

/**
 * @typedef {object} CheckoutState
 * @property {string} branch          the current branch, "" for a detached HEAD
 * @property {string[]} modified      the tracked files with a change that is not committed
 * @property {number | null} behind   commits of the remote branch that the checkout has not; null when the remote did not answer
 * @property {number | null} ahead    commits of the checkout that the remote branch has not; null when the remote did not answer
 */

/**
 * Gives the problems of the checkout, each one with what to do. No problem: the release can start.
 * @param {CheckoutState} state
 * @returns {{ code: string, message: string, fix: string }[]}
 */
export function analyze(state, releaseBranch = RELEASE_BRANCH, remote = REMOTE) {
    const problems = [];
    if (state.branch !== releaseBranch) {
        problems.push({
            code: "branch",
            message: state.branch
                ? `the current branch is "${state.branch}": a release is made only from "${releaseBranch}"`
                : `HEAD is detached: a release is made only from "${releaseBranch}"`,
            fix: `git switch ${releaseBranch}`
        });
        // the other checks compare with the release branch: they say nothing useful on another branch
        return problems;
    }
    if (state.modified.length > 0) {
        const some = state.modified.slice(0, 5).join(", ");
        const more = state.modified.length > 5 ? ` and ${state.modified.length - 5} more` : "";
        problems.push({
            code: "modified",
            message: `${state.modified.length} tracked file(s) have a change that is not committed: ${some}${more}`,
            fix: "commit the change in a pull request, or discard it"
        });
    }
    if (state.behind === null || state.ahead === null) {
        problems.push({
            code: "remote",
            message: `${remote} did not answer: the checkout cannot be compared with ${remote}/${releaseBranch}`,
            fix: `check the network, then: git fetch ${remote} ${releaseBranch}`
        });
        return problems;
    }
    if (state.behind > 0) {
        problems.push({
            code: "behind",
            message: `${releaseBranch} is ${state.behind} commit(s) behind ${remote}/${releaseBranch}: the release would not hold them`,
            fix: `git pull --ff-only ${remote} ${releaseBranch}`
        });
    }
    if (state.ahead > 0) {
        problems.push({
            code: "ahead",
            message: `${releaseBranch} has ${state.ahead} commit(s) that ${remote}/${releaseBranch} has not: the release would push them without a pull request`,
            fix: "move the commit(s) to a branch and open a pull request"
        });
    }
    return problems;
}

/** 0: the release can start. 1: the checkout is not fit. 2: the remote did not answer. */
export function exitCode(problems) {
    if (problems.length === 0) {
        return 0;
    }
    return problems.every((problem) => problem.code === "remote") ? 2 : 1;
}

export function formatReport(problems, releaseBranch = RELEASE_BRANCH, remote = REMOTE) {
    if (problems.length === 0) {
        return `check-release-checkout: on ${releaseBranch}, clean, in step with ${remote}/${releaseBranch}`;
    }
    const lines = ["check-release-checkout: this checkout cannot make a release"];
    for (const problem of problems) {
        lines.push(`  - ${problem.message}`);
        lines.push(`      do: ${problem.fix}`);
    }
    return lines.join("\n");
}
