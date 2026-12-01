import micromatch from "micromatch";
import type { EffectiveConfig } from "../config/getEffectiveConfig.js";
import { PullRequest } from "../OctokitPlus.js";
import { type DefaultBranchHistory, getBranchStatus, LocalBranch } from "./localGitOperations.js";

export interface SafetyCheckResult {
  safe: boolean;
  reason?: string;
  /** Set when the branch is safe because the default branch already holds all of it, e.g. "origin/main" */
  mergedInto?: string;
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
 *   own: one whose tip is on the default branch's first-parent line, such as one just created from main, is kept.
 */
export function isBranchSafeToDelete(
  branch: LocalBranch,
  currentBranch: string,
  matchingPR: PullRequest | undefined,
  config: EffectiveConfig,
  history?: DefaultBranchHistory,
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
  if (byPullRequest.safe || !history || !history.containedTips.has(branch.sha)) {
    return byPullRequest;
  }

  // The default branch holds every commit of this branch. With no merged pull request, a tip on its first-parent line
  // means a branch that was created from it and never got commits of its own: maybe one about to be worked on.
  if (!matchingPR && history.firstParentLine.has(branch.sha)) {
    return {
      safe: false,
      reason: "no commits of its own",
    };
  }

  return { safe: true, mergedInto: history.ref };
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
): Array<{ branch: LocalBranch; safetyCheck: SafetyCheckResult; matchingPR?: PullRequest }> {
  return branches.map(branch => {
    const matchingPR = mergedPRs.get(branch.name);
    const safetyCheck = isBranchSafeToDelete(branch, currentBranch, matchingPR, config, history);

    return {
      branch,
      safetyCheck,
      matchingPR,
    };
  });
}
