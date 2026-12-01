import inquirer from "inquirer";
import ProgressBar from "progress";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OctokitPlus, PullRequest } from "../OctokitPlus.js";
import { InvalidConfigError, loadConfig } from "../utils/configLoader.js";
import { createOctokitPlus } from "../utils/createOctokitPlus.js";
import { getGitRemote } from "../utils/getGitRemote.js";
import { PromptCancelledError } from "../utils/promptWithCancel.js";
import { prunePullRequestsCommand } from "./PrunePullRequests.js";

vi.mock("../../src/utils/createOctokitPlus.js");
vi.mock("../../src/utils/getGitRemote.js");
vi.mock("../../src/utils/configLoader.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../utils/configLoader.js")>()),
  loadConfig: vi.fn(),
}));
vi.mock("progress");
vi.mock("inquirer");

const mockedCreateOctokitPlus = vi.mocked(createOctokitPlus);
const mockedGetGitRemote = vi.mocked(getGitRemote);
const mockedProgressBar = vi.mocked(ProgressBar);
const mockedInquirer = vi.mocked(inquirer);
const mockedLoadConfig = vi.mocked(loadConfig);

const repo = { name: "repo", owner: { login: "owner" }, fork: false };

const createPullRequest = (
  number: number,
  headRef: string,
  headSha: string,
  opts: { merged?: boolean; mergeCommitSha?: string | null } = {},
): PullRequest => {
  const merged = opts.merged ?? true;
  return {
    id: 1000 + number,
    number,
    title: `PR ${number}`,
    user: { login: "user" },
    state: "closed",
    head: { label: `owner:${headRef}`, ref: headRef, sha: headSha, repo },
    base: { label: "owner:main", ref: "main", sha: "base-sha", repo },
    merge_commit_sha: opts.mergeCommitSha === undefined ? `merge-${number}` : opts.mergeCommitSha,
    merged_at: merged ? "2024-01-01T00:00:00Z" : null,
  };
};

describe("PrunePullRequests (remote)", () => {
  let mockOctokitPlus: OctokitPlus;
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let remoteShas: Map<string, string>;

  const givenPullRequests = (prs: PullRequest[]) => {
    (mockOctokitPlus.getPullRequests as any).mockImplementation(() =>
      (async function*() {
        yield* prs;
      })()
    );
  };

  const run = (args: Record<string, unknown> = {}) =>
    prunePullRequestsCommand.handler!({ dryRun: false, force: true, _: [], $0: "ghouls", ...args });

  const setTTY = (value: boolean) => {
    Object.defineProperty(process.stderr, "isTTY", { value, configurable: true });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Interactive mode needs a terminal; tests that exercise the prompt run as if stdin were one
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    setTTY(false);

    remoteShas = new Map();
    mockOctokitPlus = {
      getPullRequests: vi.fn(),
      getReference: vi.fn(async (head: { ref: string }) => {
        const sha = remoteShas.get(head.ref);
        return sha ? { ref: `refs/heads/${head.ref}`, object: { sha } } : undefined;
      }),
      deleteReference: vi.fn(async () => {}),
      getDefaultBranch: vi.fn(async () => "main"),
    } as any;

    mockedCreateOctokitPlus.mockReturnValue(mockOctokitPlus);
    // No configuration files by default
    mockedLoadConfig.mockReturnValue({});
    mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
    // promptWithCancel builds its prompt with createPromptModule; route it to the mocked inquirer.prompt
    (mockedInquirer.createPromptModule as any).mockReturnValue(mockedInquirer.prompt);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("deletes branches of merged PRs whose remote head still matches", async () => {
    remoteShas.set("feature-1", "sha-1");
    givenPullRequests([createPullRequest(1, "feature-1", "sha-1")]);

    await run();

    expect(mockOctokitPlus.deleteReference).toHaveBeenCalledTimes(1);
    expect(mockOctokitPlus.deleteReference).toHaveBeenCalledWith(expect.objectContaining({ ref: "feature-1" }));
    expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: heads/feature-1 (PR #1)");
  });

  it("never deletes the branch of a PR that was closed without merging, even though it has a merge_commit_sha", async () => {
    remoteShas.set("abandoned", "sha-2");
    givenPullRequests([createPullRequest(2, "abandoned", "sha-2", { merged: false, mergeCommitSha: "test-merge" })]);

    await run();

    expect(mockOctokitPlus.getReference).not.toHaveBeenCalled();
    expect(mockOctokitPlus.deleteReference).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith("No remote branches found that can be safely deleted.");
  });

  it.each([
    "develop",
    "main",
    "release/1.0",
    "release/2024/q1",
    "release-1.0/patch",
    "hotfix/urgent",
    "hotfix/v1/urgent",
  ])(
    "never deletes protected branch %s even when it was the head of a merged PR",
    async headRef => {
      remoteShas.set(headRef, "sha-3");
      givenPullRequests([createPullRequest(3, headRef, "sha-3")]);

      await run();

      expect(mockOctokitPlus.deleteReference).not.toHaveBeenCalled();
    },
  );

  it("skips branches that moved since the PR merged", async () => {
    remoteShas.set("feature-4", "newer-sha");
    givenPullRequests([createPullRequest(4, "feature-4", "sha-4")]);

    await run();

    expect(mockOctokitPlus.deleteReference).not.toHaveBeenCalled();
  });

  it("deletes every selected branch without a progress bar when stderr is not a TTY", async () => {
    remoteShas.set("feature-5", "sha-5");
    remoteShas.set("feature-6", "sha-6");
    givenPullRequests([createPullRequest(5, "feature-5", "sha-5"), createPullRequest(6, "feature-6", "sha-6")]);

    await run();

    expect(mockedProgressBar).not.toHaveBeenCalled();
    expect(mockOctokitPlus.deleteReference).toHaveBeenCalledTimes(2);
    expect(consoleLogSpy).toHaveBeenCalledWith("  👻 Successfully deleted: 2 remote branches");
    expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("Failed to delete"));
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("uses a progress bar on a TTY in verbose mode", async () => {
    setTTY(true);
    remoteShas.set("feature-7", "sha-7");
    givenPullRequests([createPullRequest(7, "feature-7", "sha-7")]);

    await run({ verbose: true });

    expect(mockedProgressBar).toHaveBeenCalledTimes(1);
    const bar = mockedProgressBar.mock.instances[0];
    expect(bar.interrupt).toHaveBeenCalledWith("💀 Deleted: heads/feature-7 (PR #7)");
    expect(bar.terminate).toHaveBeenCalled();
  });

  it("prints plain result lines without a progress bar on a TTY by default", async () => {
    setTTY(true);
    remoteShas.set("feature-7", "sha-7");
    givenPullRequests([createPullRequest(7, "feature-7", "sha-7")]);

    await run();

    expect(mockedProgressBar).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: heads/feature-7 (PR #7)");
  });

  it("never uses a progress bar when stderr is not a TTY, even in verbose mode", async () => {
    remoteShas.set("feature-7", "sha-7");
    givenPullRequests([createPullRequest(7, "feature-7", "sha-7")]);

    await run({ verbose: true });

    expect(mockedProgressBar).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: heads/feature-7 (PR #7)");
  });

  describe("output when nothing can be deleted", () => {
    beforeEach(() => {
      // Already deleted on the remote, so there is nothing to do
      givenPullRequests([createPullRequest(10, "feature-10", "sha-10")]);
    });

    it("says so by default, without scanning detail", async () => {
      await run();

      expect(consoleLogSpy).toHaveBeenCalledWith("No remote branches found that can be safely deleted.");
      expect(consoleLogSpy).not.toHaveBeenCalledWith("Scanning for remote branches that can be safely deleted...");
      expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("Checked"));
    });

    it("adds scanning detail in verbose mode", async () => {
      await run({ verbose: true });

      expect(consoleLogSpy).toHaveBeenCalledWith("Scanning for remote branches that can be safely deleted...");
      expect(consoleLogSpy).toHaveBeenCalledWith("Checked 1 merged pull requests from this repository");
      expect(consoleLogSpy).toHaveBeenCalledWith("No remote branches found that can be safely deleted.");
    });
  });

  describe("output when a deletion fails", () => {
    beforeEach(() => {
      remoteShas.set("feature-11", "sha-11");
      remoteShas.set("feature-12", "sha-12");
      givenPullRequests([createPullRequest(11, "feature-11", "sha-11"), createPullRequest(12, "feature-12", "sha-12")]);
      (mockOctokitPlus.deleteReference as any).mockRejectedValueOnce(new Error("HTTP 422"));
    });

    it("reports the error on stderr and the failure in the summary by default", async () => {
      await run();

      expect(consoleErrorSpy).toHaveBeenCalledWith("  Error deleting heads/feature-11: HTTP 422");
      expect(consoleLogSpy).toHaveBeenCalledWith("  💀 Deleted: heads/feature-12 (PR #12)");
      expect(consoleLogSpy).toHaveBeenCalledWith("  👻 Successfully deleted: 1 remote branch");
      expect(consoleLogSpy).toHaveBeenCalledWith("  Failed to delete: 1 remote branch (see errors above)");
      expect(consoleLogSpy).not.toHaveBeenCalledWith("Scanning for remote branches that can be safely deleted...");
    });

    it("reports the error the same way in verbose mode", async () => {
      await run({ verbose: true });

      expect(consoleLogSpy).toHaveBeenCalledWith("Scanning for remote branches that can be safely deleted...");
      expect(consoleErrorSpy).toHaveBeenCalledWith("  Error deleting heads/feature-11: HTTP 422");
      expect(consoleLogSpy).toHaveBeenCalledWith("  👻 Successfully deleted: 1 remote branch");
      expect(consoleLogSpy).toHaveBeenCalledWith("  Failed to delete: 1 remote branch (see errors above)");
    });
  });

  it("does not delete anything in dry-run mode", async () => {
    remoteShas.set("feature-8", "sha-8");
    givenPullRequests([createPullRequest(8, "feature-8", "sha-8")]);

    await run({ dryRun: true, force: false });

    expect(mockedInquirer.prompt).not.toHaveBeenCalled();
    expect(mockOctokitPlus.deleteReference).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith("  [DRY RUN] Would delete: heads/feature-8 (PR #8)");
    expect(consoleLogSpy).toHaveBeenCalledWith("  Would delete: 1 remote branch");
  });

  describe("configuration", () => {
    const givenMergedBranches = (names: string[]) => {
      names.forEach(name => remoteShas.set(name, `sha-${name}`));
      givenPullRequests(names.map((name, i) => createPullRequest(i + 1, name, `sha-${name}`)));
    };

    const deletedRefs = () => (mockOctokitPlus.deleteReference as any).mock.calls.map(([head]: any) => head.ref);

    it("stops before touching any branch when a config file is invalid", async () => {
      mockedLoadConfig.mockImplementation(() => {
        throw new InvalidConfigError([]);
      });
      givenMergedBranches(["feature-1"]);

      await expect(run()).rejects.toThrow(InvalidConfigError);

      expect(mockOctokitPlus.getPullRequests).not.toHaveBeenCalled();
      expect(mockOctokitPlus.deleteReference).not.toHaveBeenCalled();
    });

    it("stops when the default branch cannot be determined", async () => {
      (mockOctokitPlus.getDefaultBranch as any).mockRejectedValueOnce(new Error("HTTP 500"));
      givenMergedBranches(["feature-1"]);

      await expect(run()).rejects.toThrow("HTTP 500");

      expect(mockOctokitPlus.deleteReference).not.toHaveBeenCalled();
    });

    it("fetches the default branch once per run", async () => {
      givenMergedBranches(["feature-1", "feature-2"]);

      await run();

      expect(mockOctokitPlus.getDefaultBranch).toHaveBeenCalledTimes(1);
      expect(mockOctokitPlus.getDefaultBranch).toHaveBeenCalledWith("owner", "repo");
    });

    it("applies configured patterns", async () => {
      mockedLoadConfig.mockReturnValue({ protectedBranches: ["$GHOULS_DEFAULT", "keep/**"] });
      givenMergedBranches(["keep/me/please", "develop", "feature-1"]);

      await run();

      expect(deletedRefs()).toEqual(["feature-1"]);
    });

    it("lets a list without $GHOULS_DEFAULT replace the other defaults", async () => {
      mockedLoadConfig.mockReturnValue({ protectedBranches: ["keep-*"] });
      givenMergedBranches(["keep-this", "develop"]);

      await run();

      expect(deletedRefs()).toEqual(["develop"]);
    });

    it("never deletes the default branch, main or master, even when the config protects nothing", async () => {
      mockedLoadConfig.mockReturnValue({ protectedBranches: [] });
      (mockOctokitPlus.getDefaultBranch as any).mockResolvedValueOnce("trunk");
      givenMergedBranches(["trunk", "main", "master", "Master", "feature-1"]);

      await run();

      expect(deletedRefs()).toEqual(["feature-1"]);
    });
  });

  describe("interactive mode", () => {
    beforeEach(() => {
      remoteShas.set("feature-9", "sha-9");
      givenPullRequests([createPullRequest(9, "feature-9", "sha-9")]);
    });

    it("deletes the branches the user keeps selected", async () => {
      mockedInquirer.prompt.mockResolvedValueOnce({ selected: ["heads/feature-9"] });

      await run({ force: false });

      expect(mockOctokitPlus.deleteReference).toHaveBeenCalledTimes(1);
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

      await expect(run({ force: false })).rejects.toEqual(
        expect.objectContaining({ name: "PromptCancelledError", reason: "escape" }),
      );

      expect(mockOctokitPlus.deleteReference).not.toHaveBeenCalled();
      expect(process.stdin.listenerCount("keypress")).toBe(0);
    });

    it("deletes nothing on Ctrl+C", async () => {
      mockedInquirer.prompt.mockRejectedValueOnce(
        Object.assign(new Error("User force closed the prompt with SIGINT"), { name: "ExitPromptError" }),
      );

      await expect(run({ force: false })).rejects.toBeInstanceOf(PromptCancelledError);

      expect(mockOctokitPlus.deleteReference).not.toHaveBeenCalled();
    });
  });
});
