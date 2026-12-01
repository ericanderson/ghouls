import micromatch from "micromatch";
import type { EffectiveConfig } from "../config/getEffectiveConfig.js";
import { PullRequest } from "../OctokitPlus.js";
import { type DefaultBranchHistory, getBranchStatus, LocalBranch } from "./localGitOperations.js";

export interface SafetyCheckResult {
  safe: boolean;
  reason?: string;
  /** Set when the branch is safe because the default branch already holds all of it, e.g. "origin/main" */
  mergedInto?: string;
  /** Set when the branch is safe because a branch on origin still holds all of it, e.g. "origin/feat/x" */
  keptOn?: string;
}

/**
 * Returns why a branch name must never be deleted, or undefined if the name itself is not protected.
 * Shared by local and remote pruning, so both apply the same effective configuration.
 */
export function getProtectedBranchReason(branchName: string, config: EffectiveConfig): string | undefined {
  // main, master and the repository's default branch, whatever the configuration says
  const branchLower = branchName.toLowerCase();
  if (config.alwaysProtectedBranches.some(name => name.toLowerCase() === branchLower)) {
    return "protected branch";
  }

  // Configured (or default) names and glob patterns, case-insensitive. Exact names are compared
  // directly too: micromatch only matches a name containing glob characters (e.g. "fix(urgent)")
  // literally when the case matches exactly.
  if (config.protectedBranches.some(pattern => pattern.toLowerCase() === branchLower)) {
    return "protected branch";
  }
  if (micromatch.isMatch(branchName, config.protectedBranches, { nocase: true, dot: true })) {
    return "protected branch";
  }

  return undefined;
}

/**
 * A PR counts as merged only when GitHub reports a merge time. `merge_commit_sha` is not enough:
 * GitHub also sets it (to a test merge commit) on PRs that were closed without merging.
 */
export function isPullRequestMerged(pr: PullRequest): boolean {
  return Boolean(pr.merged_at);
}

/**
 * Checks if a local branch is safe to delete based on various criteria.
 *
 * A branch that is not current, not protected and not checked out in a worktree is safe when either:
 * - it is exactly the head of a merged pull request, with no unpushed commits; or
 * - `history` is given and the default branch on origin already contains its tip, so nothing only the branch holds
 *   can be lost (the test `git branch -d` uses). A branch with no merged pull request must also have commits of its
 *   own: one whose tip is on the default branch's first-parent line, such as one just created from main, is kept; or
 * - `remote` is given and a branch on origin holds all of it, with no open pull request (see `checkRemoteCopy`).
 */
export function isBranchSafeToDelete(
  branch: LocalBranch,
  currentBranch: string,
  matchingPR: PullRequest | undefined,
  config: EffectiveConfig,
  history?: DefaultBranchHistory,
  remote?: RemoteCopies,
): SafetyCheckResult {
  // Never delete the current branch
  if (branch.isCurrent || branch.name === currentBranch) {
    return {
      safe: false,
      reason: "current branch",
    };
  }

  // Never delete protected branches (minimum set plus configured names and patterns)
  const protectedReason = getProtectedBranchReason(branch.name, config);
  if (protectedReason) {
    return {
      safe: false,
      reason: protectedReason,
    };
  }

  // git refuses to delete a branch that another worktree has checked out, so say so instead of failing later
  if (branch.worktreePath) {
    return {
      safe: false,
      reason: `checked out in worktree ${branch.worktreePath}`,
    };
  }

  const byPullRequest = checkMergedPullRequest(branch, matchingPR);
  if (byPullRequest.safe) {
    return byPullRequest;
  }

  if (history?.containedTips.has(branch.sha)) {
    // The default branch holds every commit of this branch. With no merged pull request, a tip on its first-parent
    // line means a branch that was created from it and never got commits of its own: maybe one someone just created
    // to start work on. Only the name would be lost (the commit stays in main), so such a branch goes once it has not
    // moved for a week.
    if (!matchingPR && history.firstParentLine.has(branch.sha) && !hasBeenIdle(branch.name, history)) {
      return {
        safe: false,
        reason: history.lastMoved
          ? `no commits of its own, created or moved in the last ${IDLE_BRANCH_DAYS} days`
          : "no commits of its own",
      };
    }
    return { safe: true, mergedInto: history.ref };
  }

  return (remote && checkRemoteCopy(branch, remote)) ?? byPullRequest;
}

/** A branch with no commits of its own may go once it has not been created or moved for this long */
export const IDLE_BRANCH_DAYS = 7;

/**
 * Whether the branch's reflog shows no creation or move in the last week. A branch whose reflog has nothing (expired)
 * counts as idle. Without reflog lookups in `history`, no branch counts as idle.
 */
function hasBeenIdle(branchName: string, history: DefaultBranchHistory): boolean {
  if (!history.lastMoved || history.now === undefined) {
    return false;
  }
  const lastMoved = history.lastMoved(branchName);
  return lastMoved === undefined || history.now - lastMoved >= IDLE_BRANCH_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * The branches on origin, read with `git ls-remote` after a fetch, and the open pull requests, so a local branch that
 * origin still holds can go.
 */
export interface RemoteCopies {
  /** origin's branches: name to commit */
  branches: Map<string, string>;
  /** Branch names with an open pull request: name to PR number */
  openPullRequests: Map<string, number>;
  /** Whether `sha` is an ancestor of, or the same as, `remoteSha` */
  isAncestor(sha: string, remoteSha: string): boolean;
}

/**
 * The remote-copy rule: a branch on origin holds every commit of this branch (its same-named branch has this commit or
 * a descendant of it, or any branch is at exactly this commit). Deleting the local copy then loses nothing. A branch
 * with an open pull request, under either name, is kept: someone is working on it.
 * Returns undefined when no branch on origin holds it.
 */
function checkRemoteCopy(branch: LocalBranch, remote: RemoteCopies): SafetyCheckResult | undefined {
  let holder: string | undefined;

  const sameName = remote.branches.get(branch.name);
  if (sameName === branch.sha || (sameName && remote.isAncestor(branch.sha, sameName))) {
    holder = branch.name;
  } else {
    holder = [...remote.branches]
      .filter(([, sha]) => sha === branch.sha)
      .map(([name]) => name)
      .sort()[0];
  }

  if (!holder) {
    return undefined;
  }

  const openPR = remote.openPullRequests.get(branch.name) ?? remote.openPullRequests.get(holder);
  if (openPR !== undefined) {
    return {
      safe: false,
      reason: `PR #${openPR} is open`,
    };
  }

  return { safe: true, keptOn: `origin/${holder}` };
}

/**
 * The pull-request rule: the branch is exactly the head of a merged pull request and has no unpushed commits.
 */
function checkMergedPullRequest(branch: LocalBranch, matchingPR: PullRequest | undefined): SafetyCheckResult {
  // Only branches that belong to a merged PR are candidates
  if (!matchingPR) {
    return {
      safe: false,
      reason: "no merged PR",
    };
  }

  // The local branch must be exactly what was merged
  if (branch.sha !== matchingPR.head.sha) {
    return {
      safe: false,
      reason: "SHA mismatch with PR head",
    };
  }

  if (!isPullRequestMerged(matchingPR)) {
    return {
      safe: false,
      reason: "PR was not merged",
    };
  }

  const branchStatus = getBranchStatus(branch.name);
  if (!branchStatus) {
    return {
      safe: false,
      reason: "could not determine upstream status",
    };
  }

  if (branchStatus.ahead > 0) {
    return {
      safe: false,
      reason: `${branchStatus.ahead} unpushed commit${branchStatus.ahead === 1 ? "" : "s"}`,
    };
  }

  return { safe: true };
}

/**
 * Filters branches that are safe to delete and returns them with their safety status
 */
export function filterSafeBranches(
  branches: LocalBranch[],
  currentBranch: string,
  mergedPRs: Map<string, PullRequest>,
  config: EffectiveConfig,
  history?: DefaultBranchHistory,
  remote?: RemoteCopies,
): Array<{ branch: LocalBranch; safetyCheck: SafetyCheckResult; matchingPR?: PullRequest }> {
  return branches.map(branch => {
    const matchingPR = mergedPRs.get(branch.name);
    const safetyCheck = isBranchSafeToDelete(branch, currentBranch, matchingPR, config, history, remote);

    return {
      branch,
      safetyCheck,
      matchingPR,
    };
  });
}
