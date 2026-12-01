import inquirer from "inquirer";
import ProgressBar from "progress";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OctokitPlus, PullRequest } from "../OctokitPlus.js";
import { filterSafeBranches } from "../utils/branchSafetyChecks.js";
import { InvalidConfigError, loadConfig } from "../utils/configLoader.js";
import { createOctokitPlus } from "../utils/createOctokitPlus.js";
import { getGitRemote } from "../utils/getGitRemote.js";
import {
  deleteLocalBranch,
  forceDeleteBranchAtSha,
  getBranchStatus,
  getCurrentBranch,
  getLocalBranches,
  isGitRepository,
  readDefaultBranchHistory,
  readRemoteBranches,
} from "../utils/localGitOperations.js";
import type { LocalBranch } from "../utils/localGitOperations.js";
import { PromptCancelledError } from "../utils/promptWithCancel.js";
import { pruneLocalBranchesCommand } from "./PruneLocalBranches.js";

// Mock all dependencies
vi.mock("../../src/utils/createOctokitPlus.js");
vi.mock("../../src/utils/getGitRemote.js");
vi.mock("../../src/utils/localGitOperations.js");
vi.mock("../../src/utils/configLoader.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../utils/configLoader.js")>()),
  loadConfig: vi.fn(),
}));
vi.mock("../../src/utils/branchSafetyChecks.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../utils/branchSafetyChecks.js")>()),
  filterSafeBranches: vi.fn(),
}));
vi.mock("progress");
vi.mock("inquirer");

const mockedCreateOctokitPlus = vi.mocked(createOctokitPlus);
const mockedGetGitRemote = vi.mocked(getGitRemote);
const mockedGetLocalBranches = vi.mocked(getLocalBranches);
const mockedGetCurrentBranch = vi.mocked(getCurrentBranch);
const mockedDeleteLocalBranch = vi.mocked(deleteLocalBranch);
const mockedForceDeleteBranchAtSha = vi.mocked(forceDeleteBranchAtSha);
const mockedIsGitRepository = vi.mocked(isGitRepository);
const mockedGetBranchStatus = vi.mocked(getBranchStatus);
const mockedFilterSafeBranches = vi.mocked(filterSafeBranches);
const mockedReadDefaultBranchHistory = vi.mocked(readDefaultBranchHistory);
const mockedReadRemoteBranches = vi.mocked(readRemoteBranches);
const mockedLoadConfig = vi.mocked(loadConfig);
const mockedInquirer = vi.mocked(inquirer);
const mockedProgressBar = vi.mocked(ProgressBar);

describe("PruneLocalBranches", () => {
  let mockOctokitPlus: OctokitPlus;
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  const createLocalBranch = (name: string, sha: string, isCurrent: boolean = false): LocalBranch => ({
    name,
    sha,
    isCurrent,
  });

  const createPullRequest = (
    number: number,
    headRef: string,
    headSha: string,
    mergeCommitSha?: string,
  ): PullRequest => ({
    id: 123 + number,
    number,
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

  beforeEach(() => {
    vi.clearAllMocks();
    // Interactive mode needs a terminal; tests that exercise the prompt run as if stdin were one
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

    // Mock console methods
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // Mock inquirer.prompt to auto-select all branches by default
    (mockedInquirer.prompt as any).mockImplementation(async (questions: any) => {
      if (Array.isArray(questions) && questions[0]?.type === "checkbox") {
        // Return all checked choices
        const choices = questions[0].choices;
        const selectedValues = choices
          .filter((choice: any) => choice.checked !== false)
          .map((choice: any) => choice.value);
        return { [questions[0].name]: selectedValues };
      }
      return {};
    });
    // promptWithCancel builds its prompt with createPromptModule; route it to the mocked inquirer.prompt
    (mockedInquirer.createPromptModule as any).mockReturnValue(mockedInquirer.prompt);

    // Mock process.stderr.isTTY
    Object.defineProperty(process.stderr, "isTTY", {
      value: false,
      configurable: true,
    });

    // Setup mock OctokitPlus
    mockOctokitPlus = {
      getPullRequests: vi.fn(),
      getReference: vi.fn(),
      deleteReference: vi.fn(),
      getDefaultBranch: vi.fn().mockResolvedValue("main"),
    } as any;

    mockedCreateOctokitPlus.mockReturnValue(mockOctokitPlus);
    mockedIsGitRepository.mockReturnValue(true);
    // No configuration files by default
    mockedLoadConfig.mockReturnValue({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  describe("command configuration", () => {
    it("should have correct command definition", () => {
      expect(pruneLocalBranchesCommand.command).toBe("local [repo]");
      expect(pruneLocalBranchesCommand.describe).toBe("Delete merged local branches from pull requests");
    });

    it("should configure yargs builder correctly", () => {
      const mockYargs = {
        env: vi.fn().mockReturnThis(),
        option: vi.fn().mockReturnThis(),
        positional: vi.fn().mockReturnThis(),
      };

      (pruneLocalBranchesCommand.builder as any)(mockYargs);

      expect(mockYargs.env).toHaveBeenCalled();
      expect(mockYargs.option).toHaveBeenCalledWith("dry-run", expect.any(Object));
      expect(mockYargs.option).toHaveBeenCalledWith("force", expect.any(Object));
      expect(mockYargs.option).toHaveBeenCalledWith("verbose", expect.objectContaining({ alias: "v" }));
      expect(mockYargs.positional).toHaveBeenCalledWith("repo", expect.any(Object));
    });
  });

  describe("repo string validation", () => {
    it("should parse valid repo string", () => {
      const mockYargs = {
        env: vi.fn().mockReturnThis(),
        option: vi.fn().mockReturnThis(),
        positional: vi.fn((key, config) => {
          if (key === "repo" && config.coerce) {
            const result = config.coerce("owner/repo");
            expect(result).toEqual({ owner: "owner", repo: "repo" });
          }
          return mockYargs;
        }),
      };

      (pruneLocalBranchesCommand.builder as any)(mockYargs);
    });

    it("should handle undefined repo string", () => {
      const mockYargs = {
        env: vi.fn().mockReturnThis(),
        option: vi.fn().mockReturnThis(),
        positional: vi.fn((key, config) => {
          if (key === "repo" && config.coerce) {
            const result = config.coerce(undefined);
            expect(result).toBeUndefined();
          }
          return mockYargs;
        }),
      };

      (pruneLocalBranchesCommand.builder as any)(mockYargs);
    });

    it("should reject invalid repo format", () => {
      const mockYargs = {
        env: vi.fn().mockReturnThis(),
        option: vi.fn().mockReturnThis(),
        positional: vi.fn((key, config) => {
          if (key === "repo" && config.coerce) {
            expect(() => config.coerce("invalid")).toThrow("Repository must be in the format 'owner/repo'");
            expect(() => config.coerce("owner/")).toThrow("Repository must be in the format 'owner/repo'");
            expect(() => config.coerce("/repo")).toThrow("Repository must be in the format 'owner/repo'");
          }
          return mockYargs;
        }),
      };

      (pruneLocalBranchesCommand.builder as any)(mockYargs);
    });

    it("should validate owner name format", () => {
      const mockYargs = {
        env: vi.fn().mockReturnThis(),
        option: vi.fn().mockReturnThis(),
        positional: vi.fn((key, config) => {
          if (key === "repo" && config.coerce) {
            expect(() => config.coerce("-invalid/repo")).toThrow("Invalid owner name");
            expect(() => config.coerce("invalid-/repo")).toThrow("Invalid owner name");
            expect(() => config.coerce("in@valid/repo")).toThrow("Invalid owner name");
          }
          return mockYargs;
        }),
      };

      (pruneLocalBranchesCommand.builder as any)(mockYargs);
    });

    it("should validate repo name format", () => {
      const mockYargs = {
        env: vi.fn().mockReturnThis(),
        option: vi.fn().mockReturnThis(),
        positional: vi.fn((key, config) => {
          if (key === "repo" && config.coerce) {
            expect(() => config.coerce("owner/in@valid")).toThrow("Invalid repository name");
            expect(() => config.coerce("owner/in valid")).toThrow("Invalid repository name");
          }
          return mockYargs;
        }),
      };

      (pruneLocalBranchesCommand.builder as any)(mockYargs);
    });
  });

  describe("handler execution", () => {
    it("should throw error when not in git repository", async () => {
      mockedIsGitRepository.mockReturnValue(false);

      await expect(pruneLocalBranchesCommand.handler!({ dryRun: false, _: [], $0: "ghouls" })).rejects.toThrow(
        "This command must be run from within a git repository.",
      );
    });

    it("should use provided repo when available", async () => {
      const branches = [createLocalBranch("feature-1", "abc123")];
      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: true }, matchingPR: undefined },
      ]);

      // Mock async generator for getPullRequests
      const mockPullRequests = [createPullRequest(1, "feature-1", "abc123", "merge-sha")];
      const asyncGenerator = (async function*() {
        for (const pr of mockPullRequests) {
          yield pr;
        }
      })();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      const args = {
        repo: { owner: "test-owner", repo: "test-repo" },
        dryRun: true,
        _: [],
        $0: "ghouls",
      };

      await pruneLocalBranchesCommand.handler!(args);

      expect(mockOctokitPlus.getPullRequests).toHaveBeenCalledWith({
        repo: "test-repo",
        owner: "test-owner",
        per_page: 100,
        state: "closed",
        sort: "updated",
        direction: "desc",
      });
    });

    it("should use git remote when repo not provided", async () => {
      mockedGetGitRemote.mockReturnValue({ owner: "remote-owner", repo: "remote-repo", host: "github.com" });

      const branches = [createLocalBranch("feature-1", "abc123")];
      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: true }, matchingPR: undefined },
      ]);

      // Mock async generator for getPullRequests
      const mockPullRequests = [createPullRequest(1, "feature-1", "abc123", "merge-sha")];
      const asyncGenerator = (async function*() {
        for (const pr of mockPullRequests) {
          yield pr;
        }
      })();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      const args = { dryRun: false, _: [], $0: "ghouls" };

      await pruneLocalBranchesCommand.handler!(args);

      expect(mockedGetGitRemote).toHaveBeenCalled();
      expect(mockOctokitPlus.getPullRequests).toHaveBeenCalledWith({
        repo: "remote-repo",
        owner: "remote-owner",
        per_page: 100,
        state: "closed",
        sort: "updated",
        direction: "desc",
      });
    });

    it("should throw error when no repo provided and no git remote", async () => {
      mockedGetGitRemote.mockReturnValue(null);

      await expect(pruneLocalBranchesCommand.handler!({ dryRun: false, _: [], $0: "ghouls" })).rejects.toThrow(
        "No repo specified and unable to detect from git remote. Please run from a git repository or specify owner/repo.",
      );
    });

    it("should handle empty local branches", async () => {
      mockedGetLocalBranches.mockReturnValue([]);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });

      // Mock async generator for getPullRequests
      const asyncGenerator = (async function*() {})();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      await pruneLocalBranchesCommand.handler!({ dryRun: false, _: [], $0: "ghouls" });

      expect(consoleLogSpy).toHaveBeenCalledWith("No local branches found.");
    });

    it("should handle no safe branches to delete", async () => {
      const branches = [
        createLocalBranch("main", "abc123", true),
        createLocalBranch("develop", "def456"),
      ];
      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });

      // All branches are unsafe
      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: false, reason: "current branch" }, matchingPR: undefined },
        { branch: branches[1], safetyCheck: { safe: false, reason: "protected branch" }, matchingPR: undefined },
      ]);

      // Mock async generator for getPullRequests
      const asyncGenerator = (async function*() {})();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      await pruneLocalBranchesCommand.handler!({ dryRun: false, _: [], $0: "ghouls" });

      // Skip reasons are shown by default, without --verbose
      expect(consoleLogSpy).toHaveBeenCalledWith("No local branches are safe to delete.");
      expect(consoleLogSpy).toHaveBeenCalledWith("Skipping 2 unsafe branches:");
      expect(consoleLogSpy).toHaveBeenCalledWith("  - main (current branch)");
      expect(consoleLogSpy).toHaveBeenCalledWith("  - develop (protected branch)");
      // Scanning progress is verbose-only
      expect(consoleLogSpy).not.toHaveBeenCalledWith("Scanning for local branches that can be safely deleted...");
      expect(consoleLogSpy).not.toHaveBeenCalledWith("Found 2 local branches");
    });

    it("should add scanning detail to the skip reasons in verbose mode when no branch is safe", async () => {
      const branches = [
        createLocalBranch("main", "abc123", true),
        createLocalBranch("develop", "def456"),
      ];
      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: false, reason: "current branch" }, matchingPR: undefined },
        { branch: branches[1], safetyCheck: { safe: false, reason: "protected branch" }, matchingPR: undefined },
      ]);
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => (async function*() {})());

      await pruneLocalBranchesCommand.handler!({ dryRun: false, verbose: true, _: [], $0: "ghouls" });

      expect(consoleLogSpy).toHaveBeenCalledWith("Scanning for local branches that can be safely deleted...");
      expect(consoleLogSpy).toHaveBeenCalledWith("Found 2 local branches");
      expect(consoleLogSpy).toHaveBeenCalledWith("Found 0 merged pull requests");
      expect(consoleLogSpy).toHaveBeenCalledWith("No local branches are safe to delete.");
      expect(consoleLogSpy).toHaveBeenCalledWith("Skipping 2 unsafe branches:");
      expect(consoleLogSpy).toHaveBeenCalledWith("  - main (current branch)");
      expect(consoleLogSpy).toHaveBeenCalledWith("  - develop (protected branch)");
    });

    it("should delete safe branches in non-dry-run mode", async () => {
      const branches = [createLocalBranch("feature-1", "abc123"), createLocalBranch("feature-2", "def456")];
      const pr1 = createPullRequest(1, "feature-1", "abc123", "merge-sha-1");
      const pr2 = createPullRequest(2, "feature-2", "def456", "merge-sha-2");

      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });

      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: true }, matchingPR: pr1 },
        { branch: branches[1], safetyCheck: { safe: true }, matchingPR: pr2 },
      ]);

      // Mock async generator for getPullRequests
      const mockPullRequests = [pr1, pr2];
      const asyncGenerator = (async function*() {
        for (const pr of mockPullRequests) {
          yield pr;
        }
      })();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      await pruneLocalBranchesCommand.handler!({ dryRun: false, _: [], $0: "ghouls" });

      expect(mockedDeleteLocalBranch).toHaveBeenCalledWith("feature-1");
      expect(mockedDeleteLocalBranch).toHaveBeenCalledWith("feature-2");
      expect(consoleLogSpy).toHaveBeenCalledWith("Found 2 local branches that can be safely deleted.");
      expect(consoleLogSpy).toHaveBeenCalledWith("\nDeleting 2 local branches:");
      expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: feature-1 (#1)");
      expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: feature-2 (#2)");
      expect(consoleLogSpy).toHaveBeenCalledWith("  👻 Successfully deleted: 2 local branches");
      expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("Failed to delete"));
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it("should simulate deletion in dry-run mode", async () => {
      const branches = [createLocalBranch("feature-1", "abc123")];
      const pr1 = createPullRequest(1, "feature-1", "abc123", "merge-sha-1");

      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });

      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: true }, matchingPR: pr1 },
      ]);

      // Mock async generator for getPullRequests
      const asyncGenerator = (async function*() {
        yield pr1;
      })();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      await pruneLocalBranchesCommand.handler!({ dryRun: true, _: [], $0: "ghouls" });

      expect(mockedDeleteLocalBranch).not.toHaveBeenCalled();
      expect(consoleLogSpy).toHaveBeenCalledWith("\nWould delete 1 local branch:");
      expect(consoleLogSpy).toHaveBeenCalledWith("  [DRY RUN] Would delete: feature-1 (#1)");
      expect(consoleLogSpy).toHaveBeenCalledWith("  Would delete: 1 local branch");
    });

    it("should skip branches without matching PRs", async () => {
      const branches = [createLocalBranch("feature-no-pr", "abc123")];

      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });

      // Use the real safety checks so this exercises the actual rule, not a mocked verdict
      const actual = await vi.importActual<typeof import("../utils/branchSafetyChecks.js")>(
        "../utils/branchSafetyChecks.js",
      );
      mockedFilterSafeBranches.mockImplementation(actual.filterSafeBranches);

      // Mock async generator for getPullRequests (no PRs)
      const asyncGenerator = (async function*() {})();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      await pruneLocalBranchesCommand.handler!({ dryRun: false, force: true, _: [], $0: "ghouls" });

      expect(mockedDeleteLocalBranch).not.toHaveBeenCalled();
      expect(consoleLogSpy).toHaveBeenCalledWith("  - feature-no-pr (no merged PR)");
      expect(consoleLogSpy).toHaveBeenCalledWith("No local branches are safe to delete.");
    });

    it("should handle deletion errors", async () => {
      const branches = [createLocalBranch("feature-1", "abc123")];
      const pr1 = createPullRequest(1, "feature-1", "abc123", "merge-sha-1");

      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });

      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: true }, matchingPR: pr1 },
      ]);

      // Once only: since vitest 4, restoreAllMocks no longer resets vi.fn implementations between tests
      mockedDeleteLocalBranch.mockImplementationOnce(() => {
        throw new Error("git branch -d failed");
      });
      // The verified force delete (squash/rebase fallback) fails too, so the branch can't be deleted
      mockedForceDeleteBranchAtSha.mockImplementationOnce(() => {
        throw new Error("Git deletion failed");
      });

      // Mock async generator for getPullRequests
      const asyncGenerator = (async function*() {
        yield pr1;
      })();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      await pruneLocalBranchesCommand.handler!({ dryRun: false, _: [], $0: "ghouls" });

      // The error goes to stderr by default, without --verbose; the summary states the failure on stdout
      expect(consoleErrorSpy).toHaveBeenCalledWith("  Error deleting feature-1: Git deletion failed");
      expect(consoleLogSpy).toHaveBeenCalledWith("  Successfully deleted: 0 local branches");
      expect(consoleLogSpy).toHaveBeenCalledWith("  Failed to delete: 1 local branch (see errors above)");
      expect(consoleLogSpy).not.toHaveBeenCalledWith("Scanning for local branches that can be safely deleted...");
    });

    it("should report deletion errors the same way in verbose mode", async () => {
      const branches = [createLocalBranch("feature-1", "abc123"), createLocalBranch("feature-2", "def456")];
      const pr1 = createPullRequest(1, "feature-1", "abc123", "merge-sha-1");
      const pr2 = createPullRequest(2, "feature-2", "def456", "merge-sha-2");

      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: true }, matchingPR: pr1 },
        { branch: branches[1], safetyCheck: { safe: true }, matchingPR: pr2 },
      ]);
      mockedDeleteLocalBranch.mockImplementationOnce(() => {
        throw new Error("git branch -d failed");
      });
      // The verified force delete (squash/rebase fallback) fails too, so the branch can't be deleted
      mockedForceDeleteBranchAtSha.mockImplementationOnce(() => {
        throw new Error("Git deletion failed");
      });
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() =>
        (async function*() {
          yield pr1;
          yield pr2;
        })()
      );

      await pruneLocalBranchesCommand.handler!({ dryRun: false, verbose: true, _: [], $0: "ghouls" });

      // stderr is not a TTY here, so even in verbose mode there is no progress bar
      expect(mockedProgressBar).not.toHaveBeenCalled();
      expect(consoleLogSpy).toHaveBeenCalledWith("Scanning for local branches that can be safely deleted...");
      expect(consoleErrorSpy).toHaveBeenCalledWith("  Error deleting feature-1: Git deletion failed");
      expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: feature-2 (#2)");
      expect(consoleLogSpy).toHaveBeenCalledWith("  👻 Successfully deleted: 1 local branch");
      expect(consoleLogSpy).toHaveBeenCalledWith("  Failed to delete: 1 local branch (see errors above)");
    });

    describe("squash- and rebase-merged branches", () => {
      const setUp = () => {
        const branches = [createLocalBranch("feature-1", "abc123")];
        const pr1 = createPullRequest(1, "feature-1", "abc123", "merge-sha-1");
        mockedGetLocalBranches.mockReturnValue(branches);
        mockedGetCurrentBranch.mockReturnValue("main");
        mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
        mockedFilterSafeBranches.mockReturnValue([
          { branch: branches[0], safetyCheck: { safe: true }, matchingPR: pr1 },
        ]);
        (mockOctokitPlus.getPullRequests as any).mockImplementation(() =>
          (async function*() {
            yield pr1;
          })()
        );
        return pr1;
      };

      it("uses git branch -d when git accepts it, without forcing", async () => {
        setUp();

        await pruneLocalBranchesCommand.handler!({ dryRun: false, force: true, _: [], $0: "ghouls" });

        expect(mockedDeleteLocalBranch).toHaveBeenCalledWith("feature-1");
        expect(mockedForceDeleteBranchAtSha).not.toHaveBeenCalled();
        expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: feature-1 (#1)");
      });

      it("falls back to a force delete pinned to the checked commit when git branch -d refuses", async () => {
        const pr1 = setUp();
        mockedDeleteLocalBranch.mockImplementationOnce(() => {
          throw new Error("error: the branch 'feature-1' is not fully merged");
        });

        await pruneLocalBranchesCommand.handler!({ dryRun: false, force: true, _: [], $0: "ghouls" });

        expect(mockedForceDeleteBranchAtSha).toHaveBeenCalledWith("feature-1", pr1.head.sha);
        expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: feature-1 (#1, squash/rebase-merged)");
        expect(consoleLogSpy).toHaveBeenCalledWith("  👻 Successfully deleted: 1 local branch");
      });

      it("reports an error and keeps the branch when it moved since it was checked", async () => {
        setUp();
        mockedDeleteLocalBranch.mockImplementationOnce(() => {
          throw new Error("not fully merged");
        });
        mockedForceDeleteBranchAtSha.mockImplementationOnce(() => {
          throw new Error("Failed to delete branch feature-1: it now points at 9999999, not the checked commit abc123");
        });

        await pruneLocalBranchesCommand.handler!({ dryRun: false, force: true, _: [], $0: "ghouls" });

        expect(consoleErrorSpy).toHaveBeenCalledWith(
          "  Error deleting feature-1: Failed to delete branch feature-1: it now points at 9999999, not the checked commit abc123",
        );
        expect(consoleLogSpy).toHaveBeenCalledWith("  Failed to delete: 1 local branch (see errors above)");
      });
    });

    describe("branches origin's default branch already holds", () => {
      const history = { ref: "origin/main", containedTips: new Set(["abc123"]), firstParentLine: new Set<string>() };

      const setUp = () => {
        const branches = [createLocalBranch("merged-locally", "abc123")];
        mockedGetLocalBranches.mockReturnValue(branches);
        mockedGetCurrentBranch.mockReturnValue("main");
        mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
        (mockOctokitPlus.getPullRequests as any).mockImplementation(() => (async function*() {})());
        return branches;
      };

      it("passes the history to the safety checks and labels the deletion with the default branch", async () => {
        const branches = setUp();
        mockedReadDefaultBranchHistory.mockReturnValue(history);
        mockedFilterSafeBranches.mockReturnValue([
          { branch: branches[0], safetyCheck: { safe: true, mergedInto: "origin/main" } },
        ]);
        mockedDeleteLocalBranch.mockImplementationOnce(() => {
          throw new Error("error: the branch 'merged-locally' is not fully merged");
        });

        await pruneLocalBranchesCommand.handler!({ dryRun: false, force: true, _: [], $0: "ghouls" });

        expect(mockedReadDefaultBranchHistory).toHaveBeenCalledWith("main");
        expect(mockedFilterSafeBranches).toHaveBeenCalledWith(
          branches,
          "main",
          expect.any(Map),
          expect.anything(),
          history,
          undefined,
        );
        expect(mockedForceDeleteBranchAtSha).toHaveBeenCalledWith("merged-locally", "abc123");
        // Forced only because HEAD doesn't hold it: not a squash or rebase merge
        expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: merged-locally (merged into origin/main)");
      });

      it("warns and falls back to pull requests alone when origin can't be read", async () => {
        setUp();
        mockedReadDefaultBranchHistory.mockReturnValue({ error: "git fetch origin failed: offline" });
        mockedFilterSafeBranches.mockReturnValue([]);

        await pruneLocalBranchesCommand.handler!({ dryRun: true, force: false, _: [], $0: "ghouls" });

        expect(consoleLogSpy).toHaveBeenCalledWith(
          "⚠️  git fetch origin failed: offline. Only branches of merged pull requests are checked.",
        );
        expect(mockedFilterSafeBranches).toHaveBeenCalledWith(
          expect.any(Array),
          "main",
          expect.any(Map),
          expect.anything(),
          undefined,
          undefined,
        );
      });
    });

    describe("branches a branch on origin still holds", () => {
      const setUp = () => {
        const branches = [createLocalBranch("abandoned", "abc123")];
        mockedGetLocalBranches.mockReturnValue(branches);
        mockedGetCurrentBranch.mockReturnValue("main");
        mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
        const openPR = createPullRequest(9, "in-review", "fff999");
        (mockOctokitPlus.getPullRequests as any).mockImplementation((params: { state: string }) =>
          (async function*() {
            if (params.state === "open") {
              yield openPR;
            }
          })()
        );
        return branches;
      };

      it("reads origin's branches and open PRs, and labels the deletion with the branch that keeps it", async () => {
        const branches = setUp();
        mockedReadRemoteBranches.mockReturnValue(new Map([["abandoned", "abc123"]]));
        mockedFilterSafeBranches.mockReturnValue([
          { branch: branches[0], safetyCheck: { safe: true, keptOn: "origin/abandoned" } },
        ]);

        await pruneLocalBranchesCommand.handler!({ dryRun: false, force: true, _: [], $0: "ghouls" });

        const remote = mockedFilterSafeBranches.mock.calls[0][5]!;
        expect(remote.branches).toEqual(new Map([["abandoned", "abc123"]]));
        expect(remote.openPullRequests).toEqual(new Map([["in-review", 9]]));
        expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: abandoned (kept on origin/abandoned)");
      });

      it("warns and skips the rule when origin can't be listed", async () => {
        setUp();
        mockedReadRemoteBranches.mockReturnValue({ error: "git ls-remote origin failed: offline" });
        mockedFilterSafeBranches.mockReturnValue([]);

        await pruneLocalBranchesCommand.handler!({ dryRun: true, force: false, _: [], $0: "ghouls" });

        expect(consoleLogSpy).toHaveBeenCalledWith(
          "⚠️  git ls-remote origin failed: offline. Branches are not compared with origin's.",
        );
        expect(mockedFilterSafeBranches.mock.calls[0][5]).toBeUndefined();
      });
    });

    it("should display progress information in verbose mode", async () => {
      const branches = [
        createLocalBranch("feature-1", "abc123"),
        createLocalBranch("feature-2", "def456"),
        createLocalBranch("main", "ghi789", true),
      ];
      const pr1 = createPullRequest(1, "feature-1", "abc123", "merge-sha-1");
      const pr2 = createPullRequest(2, "feature-2", "def456", "merge-sha-2");

      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });

      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: true }, matchingPR: pr1 },
        { branch: branches[1], safetyCheck: { safe: true }, matchingPR: pr2 },
        { branch: branches[2], safetyCheck: { safe: false, reason: "current branch" }, matchingPR: undefined },
      ]);

      // Mock async generator for getPullRequests
      const asyncGenerator = (async function*() {
        yield pr1;
      })();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      await pruneLocalBranchesCommand.handler!({ dryRun: false, verbose: true, _: [], $0: "ghouls" });

      expect(consoleLogSpy).toHaveBeenCalledWith("Found 3 local branches");
      expect(consoleLogSpy).toHaveBeenCalledWith("Found 1 merged pull requests");
      expect(consoleLogSpy).toHaveBeenCalledWith("Found 2 local branches that can be safely deleted.");
      expect(consoleLogSpy).toHaveBeenCalledWith("Skipping 1 unsafe branch:");
      expect(consoleLogSpy).toHaveBeenCalledWith("  - main (current branch)");
      expect(consoleLogSpy).toHaveBeenCalledWith("  Skipped (unsafe): 1");
    });

    it("should only process merged PRs", async () => {
      const branches = [createLocalBranch("feature-1", "abc123")];
      const mergedPR = createPullRequest(1, "feature-1", "abc123", "merge-sha-1");
      const closedPR = createPullRequest(2, "feature-2", "def456"); // No merge commit SHA
      // Closed without merging: GitHub still reports a (test) merge_commit_sha, but merged_at is null
      const abandonedPR = { ...createPullRequest(3, "feature-3", "fed654", "test-merge-sha"), merged_at: null };

      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });

      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: true }, matchingPR: mergedPR },
      ]);

      // Mock async generator for getPullRequests - includes both merged and closed PRs
      const asyncGenerator = (async function*() {
        yield mergedPR;
        yield closedPR;
        yield abandonedPR;
      })();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      await pruneLocalBranchesCommand.handler!({ dryRun: false, verbose: true, _: [], $0: "ghouls" });

      // Should only count the merged PR
      expect(consoleLogSpy).toHaveBeenCalledWith("Found 1 merged pull requests");
      const passedPRs = mockedFilterSafeBranches.mock.calls[0][2] as Map<string, PullRequest>;
      expect([...passedPRs.keys()]).toEqual(["feature-1"]);
    });

    it("should match a reused branch name to its most recently updated merged PR", async () => {
      const branches = [createLocalBranch("deps", "new-sha")];
      const newerPR = createPullRequest(20, "deps", "new-sha", "merge-sha-20");
      const olderPR = createPullRequest(10, "deps", "old-sha", "merge-sha-10");

      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
      mockedFilterSafeBranches.mockReturnValue([]);

      // The API returns PRs sorted by most recently updated first
      const asyncGenerator = (async function*() {
        yield newerPR;
        yield olderPR;
      })();
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => asyncGenerator);

      await pruneLocalBranchesCommand.handler!({ dryRun: true, _: [], $0: "ghouls" });

      const passedPRs = mockedFilterSafeBranches.mock.calls[0][2] as Map<string, PullRequest>;
      expect(passedPRs.get("deps")?.number).toBe(20);
    });

    describe("on a TTY", () => {
      beforeEach(() => {
        Object.defineProperty(process.stderr, "isTTY", {
          value: true,
          configurable: true,
        });

        const branches = [createLocalBranch("feature-1", "abc123")];
        const pr1 = createPullRequest(1, "feature-1", "abc123", "merge-sha-1");

        mockedGetLocalBranches.mockReturnValue(branches);
        mockedGetCurrentBranch.mockReturnValue("main");
        mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
        mockedFilterSafeBranches.mockReturnValue([
          { branch: branches[0], safetyCheck: { safe: true }, matchingPR: pr1 },
        ]);
        (mockOctokitPlus.getPullRequests as any).mockImplementation(() =>
          (async function*() {
            yield pr1;
          })()
        );
      });

      it("should use a progress bar in verbose mode", async () => {
        await pruneLocalBranchesCommand.handler!({ dryRun: false, verbose: true, _: [], $0: "ghouls" });

        expect(mockedProgressBar).toHaveBeenCalledTimes(1);
        const bar = mockedProgressBar.mock.instances[0];
        expect(bar.interrupt).toHaveBeenCalledWith("💀 Deleted: feature-1 (#1)");
        expect(bar.terminate).toHaveBeenCalled();
        // The regular messages still go to stdout
        expect(consoleLogSpy).toHaveBeenCalledWith("Scanning for local branches that can be safely deleted...");
        expect(consoleLogSpy).toHaveBeenCalledWith("Found 1 local branch");
        expect(consoleLogSpy).toHaveBeenCalledWith("\nDeleting 1 local branch:");
        expect(consoleLogSpy).toHaveBeenCalledWith("  👻 Successfully deleted: 1 local branch");
      });

      it("should print plain result lines without a progress bar by default", async () => {
        await pruneLocalBranchesCommand.handler!({ dryRun: false, _: [], $0: "ghouls" });

        expect(mockedProgressBar).not.toHaveBeenCalled();
        expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: feature-1 (#1)");
        expect(consoleLogSpy).toHaveBeenCalledWith("  👻 Successfully deleted: 1 local branch");
      });
    });
  });

  describe("configuration", () => {
    const useRealSafetyChecks = async () => {
      const actual = await vi.importActual<typeof import("../utils/branchSafetyChecks.js")>(
        "../utils/branchSafetyChecks.js",
      );
      mockedFilterSafeBranches.mockImplementation(actual.filterSafeBranches);
      mockedGetBranchStatus.mockReturnValue({ ahead: 0, behind: 0 });
    };

    beforeEach(() => {
      mockedGetCurrentBranch.mockReturnValue("some-other-branch");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
    });

    it("stops before touching any branch when a config file is invalid", async () => {
      mockedLoadConfig.mockImplementation(() => {
        throw new InvalidConfigError([]);
      });
      mockedGetLocalBranches.mockReturnValue([createLocalBranch("feature-1", "abc123")]);

      await expect(pruneLocalBranchesCommand.handler!({ dryRun: false, force: true, _: [], $0: "ghouls" })).rejects
        .toThrow(InvalidConfigError);

      expect(mockOctokitPlus.getPullRequests).not.toHaveBeenCalled();
      expect(mockedFilterSafeBranches).not.toHaveBeenCalled();
      expect(mockedDeleteLocalBranch).not.toHaveBeenCalled();
    });

    it("fetches the default branch once and passes the effective config to the safety checks", async () => {
      mockedLoadConfig.mockReturnValue({ protectedBranches: ["custom-*"] });
      (mockOctokitPlus.getDefaultBranch as any).mockResolvedValue("trunk");
      mockedGetLocalBranches.mockReturnValue([createLocalBranch("feature-1", "abc123")]);
      mockedFilterSafeBranches.mockReturnValue([]);
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() => (async function*() {})());

      await pruneLocalBranchesCommand.handler!({ dryRun: true, _: [], $0: "ghouls" });

      expect(mockOctokitPlus.getDefaultBranch).toHaveBeenCalledTimes(1);
      expect(mockOctokitPlus.getDefaultBranch).toHaveBeenCalledWith("owner", "repo");
      expect(mockedFilterSafeBranches.mock.calls[0][3]).toEqual({
        protectedBranches: ["custom-*"],
        alwaysProtectedBranches: ["main", "master", "trunk"],
      });
    });

    it("never deletes the default branch, main or master even when the config protects nothing", async () => {
      await useRealSafetyChecks();
      mockedLoadConfig.mockReturnValue({ protectedBranches: [] });
      (mockOctokitPlus.getDefaultBranch as any).mockResolvedValue("trunk");

      const names = ["trunk", "main", "master", "develop"];
      mockedGetLocalBranches.mockReturnValue(names.map(name => createLocalBranch(name, `sha-${name}`)));
      const prs = names.map((name, i) => createPullRequest(i + 1, name, `sha-${name}`, `merge-${name}`));
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() =>
        (async function*() {
          yield* prs;
        })()
      );

      await pruneLocalBranchesCommand.handler!({ dryRun: false, force: true, _: [], $0: "ghouls" });

      // The empty list replaced the other defaults, so develop goes; the minimum stays
      expect(mockedDeleteLocalBranch).toHaveBeenCalledTimes(1);
      expect(mockedDeleteLocalBranch).toHaveBeenCalledWith("develop");
      expect(consoleLogSpy).toHaveBeenCalledWith("  - trunk (protected branch)");
      expect(consoleLogSpy).toHaveBeenCalledWith("  - main (protected branch)");
      expect(consoleLogSpy).toHaveBeenCalledWith("  - master (protected branch)");
    });

    it("protects nested release branches by default", async () => {
      await useRealSafetyChecks();
      mockedGetLocalBranches.mockReturnValue([createLocalBranch("release/2024/q1", "sha-r")]);
      const pr = createPullRequest(1, "release/2024/q1", "sha-r", "merge-r");
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() =>
        (async function*() {
          yield pr;
        })()
      );

      await pruneLocalBranchesCommand.handler!({ dryRun: false, force: true, _: [], $0: "ghouls" });

      expect(mockedDeleteLocalBranch).not.toHaveBeenCalled();
      expect(consoleLogSpy).toHaveBeenCalledWith("  - release/2024/q1 (protected branch)");
    });
  });

  describe("cancelling the selection", () => {
    beforeEach(() => {
      const branches = [createLocalBranch("feature-1", "abc123")];
      const pr1 = createPullRequest(1, "feature-1", "abc123", "merge-sha-1");

      mockedGetLocalBranches.mockReturnValue(branches);
      mockedGetCurrentBranch.mockReturnValue("main");
      mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
      mockedFilterSafeBranches.mockReturnValue([
        { branch: branches[0], safetyCheck: { safe: true }, matchingPR: pr1 },
      ]);
      (mockOctokitPlus.getPullRequests as any).mockImplementation(() =>
        (async function*() {
          yield pr1;
        })()
      );
    });

    it("deletes nothing and reports the cancel when the user presses Escape", async () => {
      // A prompt that only ends when promptWithCancel aborts it, as inquirer does on Escape
      (mockedInquirer.createPromptModule as any).mockImplementation((options: any) => () =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("Prompt was aborted"), { name: "AbortPromptError" })),
          );
          process.stdin.emit("keypress", "\x1b", { name: "escape" });
        })
      );

      await expect(pruneLocalBranchesCommand.handler!({ dryRun: false, _: [], $0: "ghouls" })).rejects.toEqual(
        expect.objectContaining({ name: "PromptCancelledError", reason: "escape" }),
      );

      expect(mockedDeleteLocalBranch).not.toHaveBeenCalled();
      expect(process.stdin.listenerCount("keypress")).toBe(0);
    });

    it("deletes nothing on Ctrl+C", async () => {
      mockedInquirer.prompt.mockRejectedValueOnce(
        Object.assign(new Error("User force closed the prompt with SIGINT"), { name: "ExitPromptError" }),
      );

      await expect(pruneLocalBranchesCommand.handler!({ dryRun: false, _: [], $0: "ghouls" })).rejects
        .toBeInstanceOf(PromptCancelledError);

      expect(mockedDeleteLocalBranch).not.toHaveBeenCalled();
    });
  });
});
