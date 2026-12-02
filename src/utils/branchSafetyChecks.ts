import micromatch from "micromatch";
import type { EffectiveConfig } from "../config/getEffectiveConfig.js";
import { PullRequest } from "../OctokitPlus.js";
import { type DefaultBranchHistory, getBranchStatus, LocalBranch } from "./localGitOperations.js";

export interface SafetyCheckResult {
  safe: boolean;
  reason?: string;
  /** Set when the branch is safe because the default branch already holds all of it, e.g. "origin/main" */
  mergedInto?: string;
  /** Set when the branch is safe because a pull request closed without merging holds all of it, e.g. "closed PR #93" */
  keptIn?: string;
}

/** The reasons `isBranchSafeToDelete` gives for the current branch and for a protected name */
export const CURRENT_BRANCH_REASON = "current branch";
export const PROTECTED_BRANCH_REASON = "protected branch";

/**
 * Returns why a branch name must never be deleted, or undefined if the name itself is not protected.
 * Shared by local and remote pruning, so both apply the same effective configuration.
 */
export function getProtectedBranchReason(branchName: string, config: EffectiveConfig): string | undefined {
  // main, master and the repository's default branch, whatever the configuration says
  const branchLower = branchName.toLowerCase();
  if (config.alwaysProtectedBranches.some(name => name.toLowerCase() === branchLower)) {
    return PROTECTED_BRANCH_REASON;
  }

  // Configured (or default) names and glob patterns, case-insensitive. Exact names are compared
  // directly too: micromatch only matches a name containing glob characters (e.g. "fix(urgent)")
  // literally when the case matches exactly.
  if (config.protectedBranches.some(pattern => pattern.toLowerCase() === branchLower)) {
    return PROTECTED_BRANCH_REASON;
  }
  if (micromatch.isMatch(branchName, config.protectedBranches, { nocase: true, dot: true })) {
    return PROTECTED_BRANCH_REASON;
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
 * - `backups` is given and a pull request closed without merging holds all of it, with no open pull request (see
 *   `checkClosedPullRequestBackup`).
 */
export function isBranchSafeToDelete(
  branch: LocalBranch,
  currentBranch: string,
  matchingPR: PullRequest | undefined,
  config: EffectiveConfig,
  history?: DefaultBranchHistory,
  backups?: ClosedPullRequestBackups,
): SafetyCheckResult {
  // Never delete the current branch
  if (branch.isCurrent || branch.name === currentBranch) {
    return {
      safe: false,
      reason: CURRENT_BRANCH_REASON,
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
    // The default branch holds every commit of this branch. A tip on its first-parent line means a branch that was
    // created from it and never got commits of its own: maybe one someone just created to start work on. Only the name
    // would be lost (the commit stays in main), so such a branch goes once it has not moved for a week. The one
    // exception is a branch fast-forwarded to its own merged PR's merge commit; a merged PR that merely used the same
    // name long ago doesn't count.
    const ownMergeCommit = matchingPR !== undefined && matchingPR.merge_commit_sha === branch.sha;
    if (history.firstParentLine.has(branch.sha) && !ownMergeCommit) {
      const keepReason = checkIdle(branch, history);
      if (keepReason) {
        return { safe: false, reason: keepReason };
      }
    }
    return { safe: true, mergedInto: history.ref };
  }

  const byBackup = backups && checkClosedPullRequestBackup(branch, backups);
  if (byBackup) {
    return byBackup;
  }

  // Say more than "no merged PR" where it is known: someone is working on it, or its work is not in main
  if (!matchingPR) {
    const openPR = backups?.openPullRequests.get(branch.name);
    if (openPR !== undefined) {
      return { safe: false, reason: `open PR #${openPR}` };
    }
    if (history) {
      return { safe: false, reason: `no merged PR, commits not in ${history.ref}` };
    }
  }
  return byPullRequest;
}

/** A branch with no commits of its own may go once it has not been created or moved for this long */
export const IDLE_BRANCH_DAYS = 7;

const IDLE_BRANCH_MS = IDLE_BRANCH_DAYS * 24 * 60 * 60 * 1000;

/**
 * Parses git's `%(committerdate:iso)` ("2026-11-09 14:03:12 -0500") to milliseconds, or undefined.
 */
export function parseGitIsoDate(date: string | undefined): number | undefined {
  const match = date && /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/.exec(date.trim());
  if (!match) {
    return undefined;
  }
  const ms = Date.parse(`${match[1]}T${match[2]}${match[3]}:${match[4]}`);
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * Why a branch with no commits of its own must stay, or undefined when it may go: its reflog shows no creation or move
 * in the last week (or was expired), and holds no commit that nothing else reaches. With no reflog at all, the tip
 * commit's date stands in: a branch just created from the current default branch has a recent tip. A reflog git
 * can't read keeps the branch.
 */
function checkIdle(branch: LocalBranch, history: DefaultBranchHistory): string | undefined {
  if (!history.reflog || history.now === undefined) {
    return "no commits of its own";
  }
  const reflog = history.reflog(branch.name);
  if (reflog.kind === "unknown") {
    return "no commits of its own, and its reflog could not be read";
  }
  if (reflog.kind === "absent") {
    const tip = parseGitIsoDate(branch.lastCommitDate);
    if (tip === undefined) {
      return "no commits of its own, and nothing tells when it was created";
    }
    if (history.now - tip < IDLE_BRANCH_MS) {
      return `no commits of its own, no reflog, and its tip commit is from the last ${IDLE_BRANCH_DAYS} days`;
    }
  }
  if (reflog.kind === "moved") {
    if (history.now - reflog.at < IDLE_BRANCH_MS) {
      return `no commits of its own, created or moved in the last ${IDLE_BRANCH_DAYS} days`;
    }
    if (reflog.holdsUnreachable) {
      return "its reflog holds commits nothing else reaches";
    }
  }
  return undefined;
}

/**
 * Pull requests closed without merging, and the open ones, so a local branch that a closed pull request still holds can
 * go. GitHub keeps a pull request's commits under the pull request (`refs/pull/<n>/head`) after its branch is deleted,
 * so unlike a branch on origin, which anyone can delete later, this copy lasts.
 */
export interface ClosedPullRequestBackups {
  /** Head commits of pull requests closed without merging: commit to PR number */
  byHead: Map<string, number>;
  /** The most recently updated closed, unmerged pull request per head branch name */
  byBranch: Map<string, { number: number; sha: string }>;
  /** Branch names with an open pull request: name to PR number */
  openPullRequests: Map<string, number>;
  /** Whether `sha` is an ancestor of, or the same as, `other` */
  isAncestor(sha: string, other: string): boolean;
}

/**
 * The closed-PR rule: a pull request closed without merging holds every commit of this branch. Either the branch is at
 * exactly some closed pull request's head, or it is behind the head of the closed pull request for its own name.
 * Deleting the local copy then loses nothing: the work stays reachable from that pull request. A branch with an open
 * pull request is kept: someone is working on it. Returns undefined when no closed pull request holds it.
 */
function checkClosedPullRequestBackup(
  branch: LocalBranch,
  backups: ClosedPullRequestBackups,
): SafetyCheckResult | undefined {
  let holder = backups.byHead.get(branch.sha);
  if (holder === undefined) {
    const sameName = backups.byBranch.get(branch.name);
    if (sameName && backups.isAncestor(branch.sha, sameName.sha)) {
      holder = sameName.number;
    }
  }

  if (holder === undefined) {
    return undefined;
  }

  const openPR = backups.openPullRequests.get(branch.name);
  if (openPR !== undefined) {
    return {
      safe: false,
      reason: `open PR #${openPR}`,
    };
  }

  return { safe: true, keptIn: `closed PR #${holder}` };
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
  backups?: ClosedPullRequestBackups,
): Array<{ branch: LocalBranch; safetyCheck: SafetyCheckResult; matchingPR?: PullRequest }> {
  return branches.map(branch => {
    const matchingPR = mergedPRs.get(branch.name);
    const safetyCheck = isBranchSafeToDelete(branch, currentBranch, matchingPR, config, history, backups);

    return {
      branch,
      safetyCheck,
      matchingPR,
    };
  });
}
