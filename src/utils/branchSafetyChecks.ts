import { PullRequest } from "../OctokitPlus.js";
import { getBranchStatus, LocalBranch } from "./localGitOperations.js";

export interface SafetyCheckResult {
  safe: boolean;
  reason?: string;
}

const PROTECTED_BRANCHES = ["main", "master", "develop", "dev", "staging", "production", "prod"];

const RELEASE_PATTERNS = [
  /^release\//, // release/v1.0.0, release/1.0, etc.
  /^release-/, // release-1.0, release-v1.0.0, etc.
  /^hotfix\//, // hotfix/urgent-fix, hotfix/v1.0.1, etc.
];

/**
 * Returns why a branch name must never be deleted, or undefined if the name itself is not protected.
 * Shared by local and remote pruning.
 */
export function getProtectedBranchReason(branchName: string): string | undefined {
  const branchLower = branchName.toLowerCase();

  if (PROTECTED_BRANCHES.includes(branchLower)) {
    return "protected branch";
  }

  if (RELEASE_PATTERNS.some(pattern => pattern.test(branchLower))) {
    return "release/hotfix branch";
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
 * Checks if a local branch is safe to delete based on various criteria
 */
export function isBranchSafeToDelete(
  branch: LocalBranch,
  currentBranch: string,
  matchingPR?: PullRequest,
): SafetyCheckResult {
  // Never delete the current branch
  if (branch.isCurrent || branch.name === currentBranch) {
    return {
      safe: false,
      reason: "current branch",
    };
  }

  // Never delete main/master/develop or release/hotfix branches
  const protectedReason = getProtectedBranchReason(branch.name);
  if (protectedReason) {
    return {
      safe: false,
      reason: protectedReason,
    };
  }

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

  // Check for unpushed commits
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
  mergedPRs: Map<string, PullRequest> = new Map(),
): Array<{ branch: LocalBranch; safetyCheck: SafetyCheckResult; matchingPR?: PullRequest }> {
  return branches.map(branch => {
    const matchingPR = mergedPRs.get(branch.name);
    const safetyCheck = isBranchSafeToDelete(branch, currentBranch, matchingPR);

    return {
      branch,
      safetyCheck,
      matchingPR,
    };
  });
}
