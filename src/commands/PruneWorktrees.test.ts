import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOctokitPlus } from "../utils/createOctokitPlus.js";
import { getGitRemote } from "../utils/getGitRemote.js";
import { getRepositoryRoot } from "../utils/localGitOperations.js";
import { fetchOrigin, listWorktrees } from "../utils/worktreeOperations.js";
import { countWorktrees, pruneWorktreesCommand } from "./PruneWorktrees.js";

vi.mock("../utils/createOctokitPlus.js");
vi.mock("../utils/getGitRemote.js");
vi.mock("../utils/localGitOperations.js");
// Never let these tests run git against the repository they run in
vi.mock("../utils/worktreeOperations.js");

const mainOnly = [
  {
    path: "/repo",
    realPath: "/repo",
    head: "a".repeat(40),
    branch: "main",
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    isMain: true,
  },
];

describe("pruneWorktreesCommand", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  const getDefaultBranch = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(getRepositoryRoot).mockReturnValue("/repo");
    vi.mocked(getGitRemote).mockReturnValue({ owner: "testowner", repo: "testrepo", host: "github.com" });
    vi.mocked(createOctokitPlus).mockReturnValue({ getDefaultBranch } as any);
    vi.mocked(listWorktrees).mockReturnValue(mainOnly);
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it("refuses to run outside a git repository", async () => {
    vi.mocked(getRepositoryRoot).mockReturnValue(null);

    await expect(pruneWorktreesCommand.handler!({ repo: { owner: "o", repo: "r" } } as any)).rejects.toThrow(
      "This command must be run from within a git repository.",
    );
    expect(listWorktrees).not.toHaveBeenCalled();
  });

  it("needs owner/repo when the remote cannot be detected", async () => {
    vi.mocked(getGitRemote).mockReturnValue(null);

    await expect(pruneWorktreesCommand.handler!({} as any)).rejects.toThrow(
      "No repo specified and unable to detect from git remote",
    );
  });

  it("stops early, without fetching, when only the main worktree exists", async () => {
    await pruneWorktreesCommand.handler!({ dryRun: false, force: false } as any);

    expect(logSpy).toHaveBeenCalledWith("No worktrees found besides the main one.");
    expect(fetchOrigin).not.toHaveBeenCalled();
    expect(getDefaultBranch).not.toHaveBeenCalled();
  });

  it("is registered as the worktrees command", () => {
    expect(pruneWorktreesCommand.command).toBe("worktrees [--dry-run] [--force] [repo]");
  });
});

describe("countWorktrees", () => {
  it("pluralises", () => {
    expect(countWorktrees(0)).toBe("0 worktrees");
    expect(countWorktrees(1)).toBe("1 worktree");
    expect(countWorktrees(2)).toBe("2 worktrees");
  });
});
