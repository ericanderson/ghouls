import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequest } from "../OctokitPlus.js";
import {
  filterSafeBranches,
  getProtectedBranchReason,
  isBranchSafeToDelete,
  isPullRequestMerged,
} from "./branchSafetyChecks.js";
import type { LocalBranch } from "./localGitOperations.js";
import { getBranchStatus } from "./localGitOperations.js";

// Mock localGitOperations
vi.mock("../../src/utils/localGitOperations.js");
const mockedGetBranchStatus = vi.mocked(getBranchStatus);

describe("branchSafetyChecks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("isBranchSafeToDelete", () => {
    const createLocalBranch = (name: string, sha: string, isCurrent: boolean = false): LocalBranch => ({
      name,
      sha,
      isCurrent,
    });

    const createPullRequest = (headSha: string, mergeCommitSha?: string): PullRequest => ({
      id: 123,
      number: 1,
      user: { login: "user" },
      state: "closed",
      head: {
        label: "user:feature-branch",
        ref: "feature-branch",
        sha: headSha,
        repo: {
          name: "test-repo",
          owner: { login: "user" },
          fork: false,
        },
      },
      base: {
        label: "user:main",
        ref: "main",
        sha: "base-sha",
        repo: {
          name: "test-repo",
          owner: { login: "user" },
          fork: false,
        },
      },
      merge_commit_sha: mergeCommitSha || null,
      merged_at: mergeCommitSha ? "2024-01-01T00:00:00Z" : null,
    });

    describe("current branch checks", () => {
      it("should not allow deleting current branch (isCurrent=true)", () => {
        const branch = createLocalBranch("main", "abc123", true);
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "develop");

        expect(result).toEqual({
          safe: false,
          reason: "current branch",
        });
      });

      it("should not allow deleting branch matching current branch name", () => {
        const branch = createLocalBranch("main", "abc123", false);
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main");

        expect(result).toEqual({
          safe: false,
          reason: "current branch",
        });
      });
    });

    describe("protected branch checks", () => {
      const protectedBranches = ["main", "master", "develop", "dev", "staging", "production", "prod"];

      protectedBranches.forEach(branchName => {
        it(`should not allow deleting protected branch: ${branchName}`, () => {
          const branch = createLocalBranch(branchName, "abc123");
          mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

          const result = isBranchSafeToDelete(branch, "other-branch");

          expect(result).toEqual({
            safe: false,
            reason: "protected branch",
          });
        });

        it(`should not allow deleting protected branch with different case: ${branchName.toUpperCase()}`, () => {
          const branch = createLocalBranch(branchName.toUpperCase(), "abc123");
          mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

          const result = isBranchSafeToDelete(branch, "other-branch");

          expect(result).toEqual({
            safe: false,
            reason: "protected branch",
          });
        });
      });

      it("should allow deleting non-protected branches", () => {
        const branch = createLocalBranch("feature/test", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"));

        expect(result).toEqual({ safe: true });
      });
    });

    describe("release and hotfix branch checks", () => {
      const releaseBranches = [
        "release/v1.0.0",
        "release/1.0",
        "release/v2.1.3",
        "release/2024.1",
        "RELEASE/V1.0.0", // Test case insensitive
        "release-v1.0.0",
        "release-1.0",
        "release-v2.1.3",
        "release-2024.1",
        "RELEASE-V1.0.0", // Test case insensitive
        "hotfix/urgent-bug",
        "hotfix/v1.0.1",
        "hotfix/security-patch",
        "HOTFIX/URGENT-BUG", // Test case insensitive
      ];

      releaseBranches.forEach(branchName => {
        it(`should not allow deleting release/hotfix branch: ${branchName}`, () => {
          const branch = createLocalBranch(branchName, "abc123");
          mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

          const result = isBranchSafeToDelete(branch, "main");

          expect(result).toEqual({
            safe: false,
            reason: "release/hotfix branch",
          });
        });
      });

      const nonReleaseBranches = [
        "feature/release-notes", // Contains "release" but not a release branch
        "bugfix/hotfix-issue", // Contains "hotfix" but not a hotfix branch
        "release", // Just "release" without separator
        "hotfix", // Just "hotfix" without separator
        "releases/v1.0.0", // Plural "releases"
        "hotfixes/v1.0.1", // Plural "hotfixes"
        "pre-release/v1.0.0", // Has prefix before "release"
        "my-hotfix/urgent", // Has prefix before "hotfix"
      ];

      nonReleaseBranches.forEach(branchName => {
        it(`should allow deleting non-release branch: ${branchName}`, () => {
          const branch = createLocalBranch(branchName, "abc123");
          mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

          const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"));

          expect(result).toEqual({ safe: true });
        });
      });
    });

    describe("release and hotfix branch checks", () => {
      const releaseBranches = [
        "release/v1.0.0",
        "release/1.0",
        "release/v2.1.3",
        "release/2024.1",
        "RELEASE/V1.0.0", // Test case insensitive
        "release-v1.0.0",
        "release-1.0",
        "release-v2.1.3",
        "release-2024.1",
        "RELEASE-V1.0.0", // Test case insensitive
        "hotfix/urgent-bug",
        "hotfix/v1.0.1",
        "hotfix/security-patch",
        "HOTFIX/URGENT-BUG", // Test case insensitive
      ];

      releaseBranches.forEach(branchName => {
        it(`should not allow deleting release/hotfix branch: ${branchName}`, () => {
          const branch = createLocalBranch(branchName, "abc123");
          mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

          const result = isBranchSafeToDelete(branch, "main");

          expect(result).toEqual({
            safe: false,
            reason: "release/hotfix branch",
          });
        });
      });

      const nonReleaseBranches = [
        "feature/release-notes", // Contains "release" but not a release branch
        "bugfix/hotfix-issue", // Contains "hotfix" but not a hotfix branch
        "release", // Just "release" without separator
        "hotfix", // Just "hotfix" without separator
        "releases/v1.0.0", // Plural "releases"
        "hotfixes/v1.0.1", // Plural "hotfixes"
        "pre-release/v1.0.0", // Has prefix before "release"
        "my-hotfix/urgent", // Has prefix before "hotfix"
      ];

      nonReleaseBranches.forEach(branchName => {
        it(`should allow deleting non-release branch: ${branchName}`, () => {
          const branch = createLocalBranch(branchName, "abc123");
          mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

          const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"));

          expect(result).toEqual({ safe: true });
        });
      });
    });

    describe("PR SHA matching checks", () => {
      it("should not allow deleting when PR head SHA does not match branch SHA", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("different-sha", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr);

        expect(result).toEqual({
          safe: false,
          reason: "SHA mismatch with PR head",
        });
      });

      it("should not allow deleting when PR was not merged", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("abc123"); // No merge commit SHA
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr);

        expect(result).toEqual({
          safe: false,
          reason: "PR was not merged",
        });
      });

      it("should allow deleting when PR head SHA matches and PR was merged", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("abc123", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr);

        expect(result).toEqual({ safe: true });
      });
    });

    describe("unpushed commits checks", () => {
      it("should not allow deleting when branch has unpushed commits", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 2, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"));

        expect(result).toEqual({
          safe: false,
          reason: "2 unpushed commits",
        });
      });

      it("should handle singular unpushed commit message", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 1, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"));

        expect(result).toEqual({
          safe: false,
          reason: "1 unpushed commit",
        });
      });

      it("should allow deleting when no unpushed commits", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 2 });

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"));

        expect(result).toEqual({ safe: true });
      });

      it("should not allow deleting when branch status cannot be determined", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue(null);

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"));

        expect(result).toEqual({
          safe: false,
          reason: "could not determine upstream status",
        });
      });
    });

    describe("combined scenarios", () => {
      it("should prioritize current branch check over other checks", () => {
        const branch = createLocalBranch("main", "abc123", true);
        const pr = createPullRequest("abc123", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 5, behind: 0 });

        const result = isBranchSafeToDelete(branch, "develop", pr);

        expect(result).toEqual({
          safe: false,
          reason: "current branch",
        });
      });

      it("should prioritize protected branch check over PR checks", () => {
        const branch = createLocalBranch("main", "abc123");
        const pr = createPullRequest("abc123", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "develop", pr);

        expect(result).toEqual({
          safe: false,
          reason: "protected branch",
        });
      });

      it("should prioritize release/hotfix branch check over PR checks", () => {
        const branch = createLocalBranch("release/v1.0.0", "abc123");
        const pr = createPullRequest("abc123", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr);

        expect(result).toEqual({
          safe: false,
          reason: "release/hotfix branch",
        });
      });

      it("should prioritize release/hotfix branch check over PR checks", () => {
        const branch = createLocalBranch("release/v1.0.0", "abc123");
        const pr = createPullRequest("abc123", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr);

        expect(result).toEqual({
          safe: false,
          reason: "release/hotfix branch",
        });
      });

      it("should check PR SHA before unpushed commits", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("different-sha", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 2, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr);

        expect(result).toEqual({
          safe: false,
          reason: "SHA mismatch with PR head",
        });
      });

      it("should check merged status before unpushed commits", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("abc123"); // Not merged
        mockedGetBranchStatus.mockReturnValue({ ahead: 2, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr);

        expect(result).toEqual({
          safe: false,
          reason: "PR was not merged",
        });
      });

      it("should allow deletion when all checks pass", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("abc123", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr);

        expect(result).toEqual({ safe: true });
      });

      it("should not allow deletion without a merged PR, even when all other checks pass", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main");

        expect(result).toEqual({
          safe: false,
          reason: "no merged PR",
        });
        expect(mockedGetBranchStatus).not.toHaveBeenCalled();
      });

      it("should not treat a closed-but-unmerged PR as merged even though it has a merge_commit_sha", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        // GitHub sets merge_commit_sha (a test merge) on PRs closed without merging; merged_at stays null
        const pr = { ...createPullRequest("abc123", "test-merge-sha"), merged_at: null };
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr);

        expect(result).toEqual({
          safe: false,
          reason: "PR was not merged",
        });
      });
    });
  });

  describe("getProtectedBranchReason", () => {
    it.each(["main", "MASTER", "develop", "prod"])("flags %s as a protected branch", name => {
      expect(getProtectedBranchReason(name)).toBe("protected branch");
    });

    it.each(["release/v1.0.0", "release/2024/q1", "release-1.0", "hotfix/urgent", "hotfix/v1/urgent"])(
      "flags %s as a release/hotfix branch",
      name => {
        expect(getProtectedBranchReason(name)).toBe("release/hotfix branch");
      },
    );

    it.each(["feature/x", "releases/v1", "my-hotfix/urgent"])("does not flag %s", name => {
      expect(getProtectedBranchReason(name)).toBeUndefined();
    });
  });

  describe("isPullRequestMerged", () => {
    const pr = (merged_at: string | null | undefined, merge_commit_sha: string | null) =>
      ({ merged_at, merge_commit_sha }) as PullRequest;

    it("is true when merged_at is set", () => {
      expect(isPullRequestMerged(pr("2024-01-01T00:00:00Z", "abc"))).toBe(true);
    });

    it("is false for a closed-but-unmerged PR that still has a merge_commit_sha", () => {
      expect(isPullRequestMerged(pr(null, "test-merge-sha"))).toBe(false);
    });

    it("is false when merged_at is missing", () => {
      expect(isPullRequestMerged(pr(undefined, "abc"))).toBe(false);
    });
  });

  describe("filterSafeBranches", () => {
    const createLocalBranch = (name: string, sha: string, isCurrent: boolean = false): LocalBranch => ({
      name,
      sha,
      isCurrent,
    });

    const createPullRequest = (headRef: string, headSha: string, mergeCommitSha?: string): PullRequest => ({
      id: 123,
      number: 1,
      user: { login: "user" },
      state: "closed",
      head: {
        label: `user:${headRef}`,
        ref: headRef,
        sha: headSha,
        repo: {
          name: "test-repo",
          owner: { login: "user" },
          fork: false,
        },
      },
      base: {
        label: "user:main",
        ref: "main",
        sha: "base-sha",
        repo: {
          name: "test-repo",
          owner: { login: "user" },
          fork: false,
        },
      },
      merge_commit_sha: mergeCommitSha || null,
      merged_at: mergeCommitSha ? "2024-01-01T00:00:00Z" : null,
    });

    it("should filter branches with safety checks", () => {
      const branches = [
        createLocalBranch("main", "abc123", true),
        createLocalBranch("feature-1", "def456"),
        createLocalBranch("feature-2", "ghi789"),
      ];

      const mergedPRs = new Map([
        ["feature-1", createPullRequest("feature-1", "def456", "merge-sha-1")],
        ["feature-2", createPullRequest("feature-2", "ghi789", "merge-sha-2")],
      ]);

      mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

      const result = filterSafeBranches(branches, "main", mergedPRs);

      expect(result).toHaveLength(3);

      // Check main branch (unsafe - current)
      expect(result[0]).toEqual({
        branch: branches[0],
        safetyCheck: { safe: false, reason: "current branch" },
        matchingPR: undefined,
      });

      // Check feature-1 (safe)
      expect(result[1]).toEqual({
        branch: branches[1],
        safetyCheck: { safe: true },
        matchingPR: mergedPRs.get("feature-1"),
      });

      // Check feature-2 (safe)
      expect(result[2]).toEqual({
        branch: branches[2],
        safetyCheck: { safe: true },
        matchingPR: mergedPRs.get("feature-2"),
      });
    });

    it("should handle branches without matching PRs", () => {
      const branches = [
        createLocalBranch("feature-1", "def456"),
        createLocalBranch("feature-2", "ghi789"),
      ];

      const mergedPRs = new Map([
        ["feature-1", createPullRequest("feature-1", "def456", "merge-sha-1")],
      ]);

      mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

      const result = filterSafeBranches(branches, "main", mergedPRs);

      expect(result).toHaveLength(2);

      // Check feature-1 (has PR)
      expect(result[0]).toEqual({
        branch: branches[0],
        safetyCheck: { safe: true },
        matchingPR: mergedPRs.get("feature-1"),
      });

      // Check feature-2 (no PR)
      expect(result[1]).toEqual({
        branch: branches[1],
        safetyCheck: { safe: false, reason: "no merged PR" },
        matchingPR: undefined,
      });
    });

    it("should handle empty branches array", () => {
      const result = filterSafeBranches([], "main", new Map());

      expect(result).toEqual([]);
    });

    it("should handle empty merged PRs map", () => {
      const branches = [
        createLocalBranch("feature-1", "def456"),
      ];

      mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

      const result = filterSafeBranches(branches, "main");

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        branch: branches[0],
        safetyCheck: { safe: false, reason: "no merged PR" },
        matchingPR: undefined,
      });
    });

    it("should handle mixed safe and unsafe branches", () => {
      const branches = [
        createLocalBranch("main", "abc123"),
        createLocalBranch("develop", "def456"),
        createLocalBranch("release/v1.0.0", "mno345"),
        createLocalBranch("feature-safe", "ghi789"),
        createLocalBranch("feature-unpushed", "jkl012"),
      ];

      const mergedPRs = new Map([
        ["feature-safe", createPullRequest("feature-safe", "ghi789", "merge-sha")],
        ["feature-unpushed", createPullRequest("feature-unpushed", "jkl012", "merge-sha")],
      ]);

      mockedGetBranchStatus.mockImplementation((branchName) => {
        if (branchName === "feature-unpushed") {
          return { ahead: 3, behind: 0 };
        }
        return { ahead: 0, behind: 0 };
      });

      const result = filterSafeBranches(branches, "other", mergedPRs);

      expect(result).toHaveLength(5);

      // main - protected
      expect(result[0].safetyCheck).toEqual({
        safe: false,
        reason: "protected branch",
      });

      // develop - protected
      expect(result[1].safetyCheck).toEqual({
        safe: false,
        reason: "protected branch",
      });

      // release/v1.0.0 - release branch
      expect(result[2].safetyCheck).toEqual({
        safe: false,
        reason: "release/hotfix branch",
      });

      // release/v1.0.0 - release branch
      expect(result[2].safetyCheck).toEqual({
        safe: false,
        reason: "release/hotfix branch",
      });

      // feature-safe - safe
      expect(result[3].safetyCheck).toEqual({ safe: true });

      // feature-unpushed - has unpushed commits
      expect(result[4].safetyCheck).toEqual({
        safe: false,
        reason: "3 unpushed commits",
      });
    });

    it("should call getBranchStatus for each branch with a matching merged PR", () => {
      const branches = [
        createLocalBranch("feature-1", "def456"),
        createLocalBranch("feature-2", "ghi789"),
      ];
      const mergedPRs = new Map([
        ["feature-1", createPullRequest("feature-1", "def456", "merge-sha-1")],
        ["feature-2", createPullRequest("feature-2", "ghi789", "merge-sha-2")],
      ]);

      mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

      filterSafeBranches(branches, "main", mergedPRs);

      expect(mockedGetBranchStatus).toHaveBeenCalledTimes(2);
      expect(mockedGetBranchStatus).toHaveBeenCalledWith("feature-1");
      expect(mockedGetBranchStatus).toHaveBeenCalledWith("feature-2");
    });
  });
});
