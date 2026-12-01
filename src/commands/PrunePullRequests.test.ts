import inquirer from "inquirer";
import ProgressBar from "progress";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OctokitPlus, PullRequest } from "../OctokitPlus.js";
import { createOctokitPlus } from "../utils/createOctokitPlus.js";
import { getGitRemote } from "../utils/getGitRemote.js";
import { prunePullRequestsCommand } from "./PrunePullRequests.js";

vi.mock("../../src/utils/createOctokitPlus.js");
vi.mock("../../src/utils/getGitRemote.js");
vi.mock("progress");
vi.mock("inquirer");

const mockedCreateOctokitPlus = vi.mocked(createOctokitPlus);
const mockedGetGitRemote = vi.mocked(getGitRemote);
const mockedProgressBar = vi.mocked(ProgressBar);
const mockedInquirer = vi.mocked(inquirer);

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
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    setTTY(false);

    remoteShas = new Map();
    mockOctokitPlus = {
      getPullRequests: vi.fn(),
      getReference: vi.fn(async (head: { ref: string }) => {
        const sha = remoteShas.get(head.ref);
        return sha ? { ref: `refs/heads/${head.ref}`, object: { sha } } : undefined;
      }),
      deleteReference: vi.fn(async () => {}),
    } as any;

    mockedCreateOctokitPlus.mockReturnValue(mockOctokitPlus);
    mockedGetGitRemote.mockReturnValue({ owner: "owner", repo: "repo", host: "github.com" });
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
    expect(consoleLogSpy).toHaveBeenCalledWith("Deleted: heads/feature-1 (PR #1)");
  });

  it("never deletes the branch of a PR that was closed without merging, even though it has a merge_commit_sha", async () => {
    remoteShas.set("abandoned", "sha-2");
    givenPullRequests([createPullRequest(2, "abandoned", "sha-2", { merged: false, mergeCommitSha: "test-merge" })]);

    await run();

    expect(mockOctokitPlus.getReference).not.toHaveBeenCalled();
    expect(mockOctokitPlus.deleteReference).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith("\nNo branches found that can be safely deleted.");
  });

  it.each(["develop", "main", "release/1.0", "hotfix/urgent"])(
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
    expect(consoleLogSpy).toHaveBeenCalledWith("  Successfully deleted: 2 branches");
    expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("Errors:"));
  });

  it("uses a progress bar on a TTY", async () => {
    setTTY(true);
    remoteShas.set("feature-7", "sha-7");
    givenPullRequests([createPullRequest(7, "feature-7", "sha-7")]);

    await run();

    expect(mockedProgressBar).toHaveBeenCalledTimes(1);
    const bar = mockedProgressBar.mock.instances[0];
    expect(bar.interrupt).toHaveBeenCalledWith("Deleted: heads/feature-7 (PR #7)");
    expect(bar.terminate).toHaveBeenCalled();
  });

  it("does not delete anything in dry-run mode", async () => {
    remoteShas.set("feature-8", "sha-8");
    givenPullRequests([createPullRequest(8, "feature-8", "sha-8")]);

    await run({ dryRun: true, force: false });

    expect(mockedInquirer.prompt).not.toHaveBeenCalled();
    expect(mockOctokitPlus.deleteReference).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith("[DRY RUN] Would delete: heads/feature-8 (PR #8)");
  });
});
