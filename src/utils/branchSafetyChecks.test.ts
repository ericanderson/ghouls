import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getEffectiveConfig, GHOULS_DEFAULT_PLACEHOLDER } from "../config/getEffectiveConfig.js";
import { GhoulsConfig } from "../config/GhoulsConfig.js";
import type { PullRequest } from "../OctokitPlus.js";
import {
  filterSafeBranches,
  getProtectedBranchReason,
  isBranchSafeToDelete,
  isPullRequestMerged,
} from "./branchSafetyChecks.js";
import type { BranchReflog, LocalBranch } from "./localGitOperations.js";
import { getBranchStatus } from "./localGitOperations.js";

// Mock localGitOperations
vi.mock("../../src/utils/localGitOperations.js");
const mockedGetBranchStatus = vi.mocked(getBranchStatus);

// No configuration file and no known default branch: the built-in defaults plus main and master
const defaults = getEffectiveConfig();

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

        const result = isBranchSafeToDelete(branch, "develop", undefined, defaults);

        expect(result).toEqual({
          safe: false,
          reason: "current branch",
        });
      });

      it("should not allow deleting branch matching current branch name", () => {
        const branch = createLocalBranch("main", "abc123", false);
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", undefined, defaults);

        expect(result).toEqual({
          safe: false,
          reason: "current branch",
        });
      });
    });

    describe("branches the default branch already holds", () => {
      const history = (contained: string[], firstParent: string[] = []) => ({
        ref: "origin/main",
        containedTips: new Set(contained),
        firstParentLine: new Set(firstParent),
      });

      it("allows a branch with no PR whose commits are all on the default branch", () => {
        const branch = createLocalBranch("merged-locally", "abc123");

        const result = isBranchSafeToDelete(branch, "main", undefined, defaults, history(["abc123"]));

        expect(result).toEqual({ safe: true, mergedInto: "origin/main" });
        expect(mockedGetBranchStatus).not.toHaveBeenCalled();
      });

      it("keeps a branch with no PR whose tip is on the default branch's first-parent line", () => {
        const branch = createLocalBranch("just-created", "abc123");

        const result = isBranchSafeToDelete(branch, "main", undefined, defaults, history(["abc123"], ["abc123"]));

        expect(result).toEqual({ safe: false, reason: "no commits of its own" });
      });

      describe("with no commits of its own, by what its reflog says", () => {
        const DAY = 24 * 60 * 60 * 1000;
        const NOW = Date.UTC(2026, 11, 1);
        const withReflog = (reflog: BranchReflog) => ({
          ...history(["abc123"], ["abc123"]),
          reflog: vi.fn(() => reflog),
          now: NOW,
        });
        const moved = (daysAgo: number, holdsUnreachable = false): BranchReflog => ({
          kind: "moved",
          at: NOW - daysAgo * DAY,
          holdsUnreachable,
        });
        const check = (h: ReturnType<typeof withReflog>, name = "leftover", matchingPR?: PullRequest) =>
          isBranchSafeToDelete(createLocalBranch(name, "abc123"), "main", matchingPR, defaults, h);

        it("keeps a branch created or moved in the last 7 days", () => {
          const h = withReflog(moved(6));
          expect(check(h, "just-created")).toEqual({
            safe: false,
            reason: "no commits of its own, created or moved in the last 7 days",
          });
          expect(h.reflog).toHaveBeenCalledWith("just-created");
        });

        it("allows one that has not moved for 7 days", () => {
          expect(check(withReflog(moved(7)))).toEqual({ safe: true, mergedInto: "origin/main" });
        });

        it("allows one whose reflog was expired", () => {
          expect(check(withReflog({ kind: "expired" }))).toEqual({ safe: true, mergedInto: "origin/main" });
        });

        it("keeps one whose reflog git could not read", () => {
          expect(check(withReflog({ kind: "unknown" }))).toEqual({
            safe: false,
            reason: "no commits of its own, and its reflog could not be read",
          });
        });

        describe("with no reflog at all, by its tip commit's date", () => {
          const gitDate = (ms: number) => {
            // git's %(committerdate:iso), in UTC
            const iso = new Date(ms).toISOString();
            return `${iso.slice(0, 10)} ${iso.slice(11, 19)} +0000`;
          };
          const checkTip = (tipMs: number | undefined) =>
            isBranchSafeToDelete(
              {
                ...createLocalBranch("leftover", "abc123"),
                ...(tipMs === undefined ? {} : { lastCommitDate: gitDate(tipMs) }),
              },
              "main",
              undefined,
              defaults,
              withReflog({ kind: "absent" }),
            );

          it("allows one whose tip commit is 7 or more days old", () => {
            expect(checkTip(NOW - 7 * DAY)).toEqual({ safe: true, mergedInto: "origin/main" });
          });

          it("keeps one whose tip commit is from the last 7 days", () => {
            expect(checkTip(NOW - 6 * DAY)).toEqual({
              safe: false,
              reason: "no commits of its own, no reflog, and its tip commit is from the last 7 days",
            });
          });

          it("keeps one with no tip date either", () => {
            expect(checkTip(undefined)).toEqual({
              safe: false,
              reason: "no commits of its own, and nothing tells when it was created",
            });
          });
        });

        it("keeps an idle one whose reflog holds commits nothing else reaches", () => {
          expect(check(withReflog(moved(30, true)))).toEqual({
            safe: false,
            reason: "its reflog holds commits nothing else reaches",
          });
        });

        it("applies to a reused name too: an old merged PR with the same name doesn't skip the wait", () => {
          const oldPR = createPullRequest("old-head", "old-merge-commit");
          expect(check(withReflog(moved(0)), "fix-ci", oldPR)).toEqual({
            safe: false,
            reason: "no commits of its own, created or moved in the last 7 days",
          });
        });

        it("skips the wait for a branch fast-forwarded to its own merged PR's merge commit", () => {
          const ownPR = createPullRequest("feature-head", "abc123");
          expect(check(withReflog(moved(0)), "feature", ownPR)).toEqual({ safe: true, mergedInto: "origin/main" });
        });

        it("still keeps an idle one checked out in a worktree", () => {
          const branch = { ...createLocalBranch("leftover", "abc123"), worktreePath: "/wt" };
          expect(isBranchSafeToDelete(branch, "main", undefined, defaults, withReflog({ kind: "expired" }))).toEqual({
            safe: false,
            reason: "checked out in worktree /wt",
          });
        });
      });

      it("keeps a branch with no PR that the default branch does not hold", () => {
        const branch = createLocalBranch("unmerged", "abc123");

        const result = isBranchSafeToDelete(branch, "main", undefined, defaults, history(["other"]));

        expect(result).toEqual({ safe: false, reason: "no merged PR, commits not in origin/main" });
      });

      it("allows a branch behind or past its merged PR's head when the default branch holds it", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("def456", "merge-sha");

        expect(isBranchSafeToDelete(branch, "main", pr, defaults, history(["abc123"]))).toEqual({
          safe: true,
          mergedInto: "origin/main",
        });
        // A tip on the first-parent line is fine only when it is that PR's own merge commit (fast-forwarded to it)
        const mergedAtTip = createPullRequest("def456", "abc123");
        expect(isBranchSafeToDelete(branch, "main", mergedAtTip, defaults, history(["abc123"], ["abc123"]))).toEqual({
          safe: true,
          mergedInto: "origin/main",
        });
        expect(isBranchSafeToDelete(branch, "main", pr, defaults, history(["abc123"], ["abc123"]))).toEqual({
          safe: false,
          reason: "no commits of its own",
        });
      });

      it("still keeps a SHA mismatch the default branch does not hold, such as commits after a squash merge", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("def456", "merge-sha");

        expect(isBranchSafeToDelete(branch, "main", pr, defaults, history([]))).toEqual({
          safe: false,
          reason: "SHA mismatch with PR head",
        });
      });

      it("allows a branch whose upstream is behind, when the default branch holds it", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 2, behind: 0 });

        const result = isBranchSafeToDelete(
          branch,
          "main",
          createPullRequest("abc123", "merge-sha"),
          defaults,
          history(["abc123"]),
        );

        expect(result).toEqual({ safe: true, mergedInto: "origin/main" });
      });

      it("prefers the pull-request rule when it holds, without the mergedInto label", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(
          branch,
          "main",
          createPullRequest("abc123", "merge-sha"),
          defaults,
          history(["abc123"]),
        );

        expect(result).toEqual({ safe: true });
      });

      it("never overrides the current, protected or worktree checks", () => {
        const contained = history(["abc123"]);
        expect(isBranchSafeToDelete(createLocalBranch("x", "abc123", true), "x", undefined, defaults, contained))
          .toEqual({ safe: false, reason: "current branch" });
        expect(isBranchSafeToDelete(createLocalBranch("develop", "abc123"), "main", undefined, defaults, contained))
          .toEqual({ safe: false, reason: "protected branch" });
        expect(
          isBranchSafeToDelete(
            { ...createLocalBranch("x", "abc123"), worktreePath: "/wt" },
            "main",
            undefined,
            defaults,
            contained,
          ),
        ).toEqual({ safe: false, reason: "checked out in worktree /wt" });
      });
    });

    describe("branches a pull request closed without merging still holds", () => {
      const backups = (
        {
          heads = {} as Record<string, number>,
          branches = {} as Record<string, { number: number; sha: string }>,
          open = {} as Record<string, number>,
          ancestors = [] as Array<[string, string]>,
        } = {},
      ) => ({
        byHead: new Map(Object.entries(heads)),
        byBranch: new Map(Object.entries(branches)),
        openPullRequests: new Map(Object.entries(open)),
        isAncestor: vi.fn((sha: string, other: string) => ancestors.some(([a, b]) => a === sha && b === other)),
      });
      const check = (branch: LocalBranch, b: ReturnType<typeof backups>) =>
        isBranchSafeToDelete(branch, "main", undefined, defaults, undefined, b);

      it("allows a branch at exactly a closed PR's head, whatever the PR's branch was called", () => {
        expect(check(createLocalBranch("bsky", "abc123"), backups({ heads: { abc123: 93 } }))).toEqual({
          safe: true,
          keptIn: "closed PR #93",
        });
      });

      it("allows a branch behind the head of the closed PR for its own name", () => {
        const b = backups({
          branches: { abandoned: { number: 124, sha: "def456" } },
          ancestors: [["abc123", "def456"]],
        });
        expect(check(createLocalBranch("abandoned", "abc123"), b)).toEqual({ safe: true, keptIn: "closed PR #124" });
        expect(b.isAncestor).toHaveBeenCalledWith("abc123", "def456");
      });

      it("keeps a branch ahead of its closed PR's head, which holds only part of it", () => {
        const b = backups({ branches: { abandoned: { number: 124, sha: "older" } } });
        expect(check(createLocalBranch("abandoned", "abc123"), b)).toEqual({ safe: false, reason: "no merged PR" });
      });

      it("keeps a branch only a branch on origin holds, with no closed PR", () => {
        expect(check(createLocalBranch("pushed", "abc123"), backups())).toEqual({
          safe: false,
          reason: "no merged PR",
        });
      });

      it("keeps a branch with an open PR", () => {
        const b = backups({ heads: { abc123: 93 }, open: { abandoned: 12 } });
        expect(check(createLocalBranch("abandoned", "abc123"), b)).toEqual({ safe: false, reason: "open PR #12" });
      });

      it("never overrides the current, protected or worktree checks", () => {
        const b = backups({ heads: { abc123: 93 } });
        expect(isBranchSafeToDelete(createLocalBranch("x", "abc123", true), "x", undefined, defaults, undefined, b))
          .toEqual({ safe: false, reason: "current branch" });
        expect(
          isBranchSafeToDelete(createLocalBranch("develop", "abc123"), "main", undefined, defaults, undefined, b),
        ).toEqual({ safe: false, reason: "protected branch" });
        expect(
          isBranchSafeToDelete(
            { ...createLocalBranch("x", "abc123"), worktreePath: "/wt" },
            "main",
            undefined,
            defaults,
            undefined,
            b,
          ),
        ).toEqual({ safe: false, reason: "checked out in worktree /wt" });
      });

      it("leaves a fresh branch from main to the default-branch rule, which keeps it", () => {
        const history = {
          ref: "origin/main",
          containedTips: new Set(["abc123"]),
          firstParentLine: new Set(["abc123"]),
        };
        const result = isBranchSafeToDelete(
          createLocalBranch("fresh", "abc123"),
          "main",
          undefined,
          defaults,
          history,
          backups({ heads: { abc123: 93 } }),
        );
        expect(result).toEqual({ safe: false, reason: "no commits of its own" });
      });
    });

    describe("worktree checks", () => {
      it("should not allow deleting a merged branch checked out in another worktree", () => {
        const branch = { ...createLocalBranch("feature-branch", "abc123"), worktreePath: "/repo/.worktrees/feature" };
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"), defaults);

        expect(result).toEqual({
          safe: false,
          reason: "checked out in worktree /repo/.worktrees/feature",
        });
      });

      it("should report the current branch as current, not as a worktree", () => {
        const branch = { ...createLocalBranch("feature-branch", "abc123", true), worktreePath: "/repo" };

        const result = isBranchSafeToDelete(branch, "feature-branch", undefined, defaults);

        expect(result).toEqual({ safe: false, reason: "current branch" });
      });

      it("should report a protected branch as protected, even when another worktree has it checked out", () => {
        const branch = { ...createLocalBranch("main", "abc123"), worktreePath: "/repo" };

        const result = isBranchSafeToDelete(branch, "feature-branch", undefined, defaults);

        expect(result).toEqual({ safe: false, reason: "protected branch" });
      });
    });

    describe("protected branch checks", () => {
      const protectedBranches = ["main", "master", "develop", "dev", "staging", "production", "prod"];

      protectedBranches.forEach(branchName => {
        it(`should not allow deleting protected branch: ${branchName}`, () => {
          const branch = createLocalBranch(branchName, "abc123");
          mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

          const result = isBranchSafeToDelete(branch, "other-branch", undefined, defaults);

          expect(result).toEqual({
            safe: false,
            reason: "protected branch",
          });
        });

        it(`should not allow deleting protected branch with different case: ${branchName.toUpperCase()}`, () => {
          const branch = createLocalBranch(branchName.toUpperCase(), "abc123");
          mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

          const result = isBranchSafeToDelete(branch, "other-branch", undefined, defaults);

          expect(result).toEqual({
            safe: false,
            reason: "protected branch",
          });
        });
      });

      it("should allow deleting non-protected branches", () => {
        const branch = createLocalBranch("feature/test", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"), defaults);

        expect(result).toEqual({ safe: true });
      });
    });

    describe("release and hotfix branch checks (via glob patterns)", () => {
      const releaseBranches = [
        "release/v1.0.0",
        "release/1.0",
        "release/v2.1.3",
        "release/2024.1",
        "RELEASE/V1.0.0", // Test case insensitive
        "release/2024/q1", // Nested
        "release/v1/rc/2", // Deeply nested
        "Release/2024/Q1", // Nested, case insensitive
        "release-v1.0.0",
        "release-1.0",
        "release-v2.1.3",
        "release-2024.1",
        "RELEASE-V1.0.0", // Test case insensitive
        "release-2024/q1", // Nested under a release- prefix
        "hotfix/urgent-bug",
        "hotfix/v1.0.1",
        "hotfix/security-patch",
        "HOTFIX/URGENT-BUG", // Test case insensitive
        "hotfix/v1/urgent", // Nested
        "release", // release/** also covers the bare name
        "hotfix", // hotfix/** also covers the bare name
      ];

      releaseBranches.forEach(branchName => {
        it(`should not allow deleting release/hotfix branch: ${branchName}`, () => {
          const branch = createLocalBranch(branchName, "abc123");
          mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

          const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"), defaults);

          expect(result).toEqual({
            safe: false,
            reason: "protected branch",
          });
        });
      });

      const nonReleaseBranches = [
        "feature/release-notes", // Contains "release" but not a release branch
        "bugfix/hotfix-issue", // Contains "hotfix" but not a hotfix branch
        "releases/v1.0.0", // Plural "releases"
        "hotfixes/v1.0.1", // Plural "hotfixes"
        "pre-release/v1.0.0", // Has prefix before "release"
        "my-hotfix/urgent", // Has prefix before "hotfix"
      ];

      nonReleaseBranches.forEach(branchName => {
        it(`should allow deleting non-release branch: ${branchName}`, () => {
          const branch = createLocalBranch(branchName, "abc123");
          mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

          const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"), defaults);

          expect(result).toEqual({ safe: true });
        });
      });
    });

    describe("PR SHA matching checks", () => {
      it("should not allow deleting when PR head SHA does not match branch SHA", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("different-sha", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr, defaults);

        expect(result).toEqual({
          safe: false,
          reason: "SHA mismatch with PR head",
        });
      });

      it("should not allow deleting when PR was not merged", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("abc123"); // No merge commit SHA
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr, defaults);

        expect(result).toEqual({
          safe: false,
          reason: "PR was not merged",
        });
      });

      it("should allow deleting when PR head SHA matches and PR was merged", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("abc123", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr, defaults);

        expect(result).toEqual({ safe: true });
      });
    });

    describe("unpushed commits checks", () => {
      it("should not allow deleting when branch has unpushed commits", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 2, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"), defaults);

        expect(result).toEqual({
          safe: false,
          reason: "2 unpushed commits",
        });
      });

      it("should handle singular unpushed commit message", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 1, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"), defaults);

        expect(result).toEqual({
          safe: false,
          reason: "1 unpushed commit",
        });
      });

      it("should allow deleting when no unpushed commits", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 2 });

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"), defaults);

        expect(result).toEqual({ safe: true });
      });

      it("should not allow deleting when branch status cannot be determined", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue(null);

        const result = isBranchSafeToDelete(branch, "main", createPullRequest("abc123", "merge-sha"), defaults);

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

        const result = isBranchSafeToDelete(branch, "develop", pr, defaults);

        expect(result).toEqual({
          safe: false,
          reason: "current branch",
        });
      });

      it("should prioritize protected branch check over PR checks", () => {
        const branch = createLocalBranch("main", "abc123");
        const pr = createPullRequest("abc123", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "develop", pr, defaults);

        expect(result).toEqual({
          safe: false,
          reason: "protected branch",
        });
      });

      it("should prioritize release/hotfix branch check over PR checks", () => {
        const branch = createLocalBranch("release/v1.0.0", "abc123");
        const pr = createPullRequest("abc123", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr, defaults);

        expect(result).toEqual({
          safe: false,
          reason: "protected branch",
        });
      });

      it("should check PR SHA before unpushed commits", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("different-sha", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 2, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr, defaults);

        expect(result).toEqual({
          safe: false,
          reason: "SHA mismatch with PR head",
        });
      });

      it("should check merged status before unpushed commits", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("abc123"); // Not merged
        mockedGetBranchStatus.mockReturnValue({ ahead: 2, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr, defaults);

        expect(result).toEqual({
          safe: false,
          reason: "PR was not merged",
        });
      });

      it("should allow deletion when all checks pass", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        const pr = createPullRequest("abc123", "merge-sha");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", pr, defaults);

        expect(result).toEqual({ safe: true });
      });

      it("should not allow deletion without a merged PR, even when all other checks pass", () => {
        const branch = createLocalBranch("feature-branch", "abc123");
        mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

        const result = isBranchSafeToDelete(branch, "main", undefined, defaults);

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

        const result = isBranchSafeToDelete(branch, "main", pr, defaults);

        expect(result).toEqual({
          safe: false,
          reason: "PR was not merged",
        });
      });
    });
  });

  describe("getProtectedBranchReason", () => {
    it.each(["main", "MASTER", "develop", "prod"])("flags %s as a protected branch", name => {
      expect(getProtectedBranchReason(name, defaults)).toBe("protected branch");
    });

    it.each([
      ["fix(urgent)", "Fix(Urgent)"],
      ["a{b,c}", "A{b,c}"],
      ["keep+(x)", "KEEP+(x)"],
    ])("matches the exact name %s case-insensitively (%s)", (pattern, name) => {
      const config = { protectedBranches: [pattern], alwaysProtectedBranches: [] };
      expect(getProtectedBranchReason(name, config)).toBe("protected branch");
    });

    it.each([
      "release/v1.0.0",
      "release/2024/q1",
      "release-1.0",
      "release-1.0/patch",
      "hotfix/urgent",
      "hotfix/v1/urgent",
    ])(
      "flags %s as a protected release/hotfix branch",
      name => {
        expect(getProtectedBranchReason(name, defaults)).toBe("protected branch");
      },
    );

    it.each(["feature/x", "releases/v1", "my-hotfix/urgent"])("does not flag %s", name => {
      expect(getProtectedBranchReason(name, defaults)).toBeUndefined();
    });

    describe("minimum protection that no configuration can remove", () => {
      it.each([
        ["a list without $GHOULS_DEFAULT", { protectedBranches: ["custom"] }],
        ["an empty list", { protectedBranches: [] }],
      ])("keeps main, master and the default branch protected with %s", (_label, config: GhoulsConfig) => {
        const effective = getEffectiveConfig(config, "trunk");

        for (const name of ["main", "master", "trunk", "MAIN", "Trunk"]) {
          expect(getProtectedBranchReason(name, effective)).toBe("protected branch");
        }
      });

      it("lets a list without $GHOULS_DEFAULT replace the other defaults", () => {
        const effective = getEffectiveConfig({ protectedBranches: ["custom"] }, "trunk");

        expect(getProtectedBranchReason("develop", effective)).toBeUndefined();
        expect(getProtectedBranchReason("release/1.0", effective)).toBeUndefined();
        expect(getProtectedBranchReason("custom", effective)).toBe("protected branch");
      });

      it("treats the default branch as an exact name, not a glob pattern", () => {
        const effective = getEffectiveConfig({ protectedBranches: [] }, "v*");

        expect(getProtectedBranchReason("v*", effective)).toBe("protected branch");
        expect(getProtectedBranchReason("v2", effective)).toBeUndefined();
      });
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

      const result = filterSafeBranches(branches, "main", mergedPRs, defaults);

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

      const result = filterSafeBranches(branches, "main", mergedPRs, defaults);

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
      const result = filterSafeBranches([], "main", new Map(), defaults);

      expect(result).toEqual([]);
    });

    it("should handle empty merged PRs map", () => {
      const branches = [
        createLocalBranch("feature-1", "def456"),
      ];

      mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });

      const result = filterSafeBranches(branches, "main", new Map(), defaults);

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

      const result = filterSafeBranches(branches, "other", mergedPRs, defaults);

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
        reason: "protected branch",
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

      filterSafeBranches(branches, "main", mergedPRs, defaults);

      expect(mockedGetBranchStatus).toHaveBeenCalledTimes(2);
      expect(mockedGetBranchStatus).toHaveBeenCalledWith("feature-1");
      expect(mockedGetBranchStatus).toHaveBeenCalledWith("feature-2");
    });
  });

  describe("configuration support", () => {
    const createLocalBranch = (name: string, sha: string, isCurrent: boolean = false): LocalBranch => ({
      name,
      sha,
      isCurrent,
    });

    const createMergedPullRequest = (headRef: string, headSha: string): PullRequest => ({
      id: 456,
      number: 2,
      user: { login: "user" },
      state: "closed",
      head: {
        label: `user:${headRef}`,
        ref: headRef,
        sha: headSha,
        repo: { name: "test-repo", owner: { login: "user" }, fork: false },
      },
      base: {
        label: "user:main",
        ref: "main",
        sha: "base-sha",
        repo: { name: "test-repo", owner: { login: "user" }, fork: false },
      },
      merge_commit_sha: "merge-sha",
      merged_at: "2024-01-01T00:00:00Z",
    });

    // Every branch below has a matching merged PR, so only the protection rules decide
    const check = (name: string, config: GhoulsConfig, defaultBranch?: string) =>
      isBranchSafeToDelete(
        createLocalBranch(name, "abc123"),
        "some-other-branch",
        createMergedPullRequest(name, "abc123"),
        getEffectiveConfig(config, defaultBranch),
      );

    beforeEach(() => {
      mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });
    });

    describe("glob patterns", () => {
      it("should support glob patterns in custom configuration", () => {
        expect(check("feature-123-test", { protectedBranches: ["main", "feature-*-test"] })).toEqual({
          safe: false,
          reason: "protected branch",
        });
      });

      it.each([
        ["experimental-feature", "experimental-*"],
        ["temp/something", "temp/*"],
        ["temp/nested/deeper", "temp/**"],
        ["backup-2024-01-01", "backup-*"],
      ])("protects %s with pattern %s", (name, pattern) => {
        expect(check(name, { protectedBranches: [pattern] })).toEqual({
          safe: false,
          reason: "protected branch",
        });
      });

      it("should handle case-insensitive glob matching", () => {
        expect(check("FEATURE-TEST", { protectedBranches: ["feature-*"] })).toEqual({
          safe: false,
          reason: "protected branch",
        });
      });

      it("should allow deletion when branch doesn't match any glob pattern", () => {
        expect(check("feature-docs-update", { protectedBranches: ["main", "release-*", "hotfix/**"] })).toEqual({
          safe: true,
        });
      });
    });

    describe("custom protected branches", () => {
      it("should use custom protected branch list", () => {
        expect(check("custom-protected", { protectedBranches: ["main", "custom-protected"] })).toEqual({
          safe: false,
          reason: "protected branch",
        });
      });

      it("should not protect other default branches when a custom list without $GHOULS_DEFAULT is provided", () => {
        expect(check("develop", { protectedBranches: ["main", "staging"] })).toEqual({ safe: true });
      });

      it("should be case-insensitive for custom protected branches", () => {
        expect(check("CUSTOM-PROTECTED", { protectedBranches: ["main", "custom-protected"] })).toEqual({
          safe: false,
          reason: "protected branch",
        });
      });

      it("should keep the defaults and add custom branches with $GHOULS_DEFAULT", () => {
        const config = { protectedBranches: [GHOULS_DEFAULT_PLACEHOLDER, "custom-protected"] };

        expect(check("custom-protected", config).safe).toBe(false);
        expect(check("develop", config).safe).toBe(false);
        expect(check("release/2024/q1", config).safe).toBe(false);
        expect(check("feature-x", config)).toEqual({ safe: true });
      });
    });

    describe("minimum protection", () => {
      it.each(["main", "master", "trunk"])(
        "never allows deleting %s, even when the configured list is empty",
        name => {
          expect(check(name, { protectedBranches: [] }, "trunk")).toEqual({
            safe: false,
            reason: "protected branch",
          });
        },
      );

      it("allows deleting other branches when the configured list is empty", () => {
        expect(check("develop", { protectedBranches: [] }, "trunk")).toEqual({ safe: true });
      });
    });

    describe("filterSafeBranches with configuration", () => {
      it("should pass configuration to isBranchSafeToDelete", () => {
        const branches = [
          createLocalBranch("custom-protected", "abc123"),
          createLocalBranch("release/v1.0.0", "def456"),
          createLocalBranch("safe-branch", "ghi789"),
        ];
        const mergedPRs = new Map([
          ["custom-protected", createMergedPullRequest("custom-protected", "abc123")],
          ["release/v1.0.0", createMergedPullRequest("release/v1.0.0", "def456")],
          ["safe-branch", createMergedPullRequest("safe-branch", "ghi789")],
        ]);

        const result = filterSafeBranches(
          branches,
          "main",
          mergedPRs,
          getEffectiveConfig({ protectedBranches: ["custom-protected"] }),
        );

        expect(result.map(r => r.safetyCheck)).toEqual([
          { safe: false, reason: "protected branch" },
          // The custom list replaced the release/** default
          { safe: true },
          { safe: true },
        ]);
      });
    });

    it("still checks the current branch first", () => {
      const result = isBranchSafeToDelete(
        createLocalBranch("custom-protected", "abc123", true),
        "custom-protected",
        undefined,
        getEffectiveConfig({ protectedBranches: ["custom-protected"] }),
      );

      expect(result).toEqual({
        safe: false,
        reason: "current branch",
      });
    });
  });
});
