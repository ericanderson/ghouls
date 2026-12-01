import { describe, expect, it } from "vitest";
import type { LocalBranch } from "../utils/localGitOperations.js";
import { displayPath, formatKeptBranches } from "./PruneLocalBranches.js";

const branch = (name: string, worktreePath?: string): LocalBranch => ({
  name,
  sha: "abc123",
  isCurrent: false,
  ...(worktreePath ? { worktreePath } : {}),
});

describe("formatKeptBranches", () => {
  it("groups kept branches into protected, worktree and other, with counts and aligned names", () => {
    const lines = formatKeptBranches(
      [
        { branch: branch("main"), safetyCheck: { safe: false, reason: "current branch" } },
        {
          branch: branch("bsky", "/home/me/src/infra__worktrees/bsky"),
          safetyCheck: { safe: false, reason: "checked out in worktree /home/me/src/infra__worktrees/bsky" },
        },
        {
          branch: branch("vault-mcp", "/home/me/.herdr/worktrees/infra/vault-mcp"),
          safetyCheck: { safe: false, reason: "checked out in worktree /home/me/.herdr/worktrees/infra/vault-mcp" },
        },
        {
          branch: branch("feat/planning"),
          safetyCheck: { safe: false, reason: "no merged PR, commits not in origin/main" },
        },
        { branch: branch("thread-yt76ui"), safetyCheck: { safe: false, reason: "open PR #205" } },
        { branch: branch("develop"), safetyCheck: { safe: false, reason: "protected branch" } },
      ],
      "/home/me/src/infra",
      "/home/me",
    );

    expect(lines).toEqual([
      "",
      "Kept: protected (2)",
      "  main     current branch",
      "  develop  protected branch",
      "",
      "Kept: checked out in a worktree (2), run `ghouls worktrees` to clean these up",
      "  bsky       ../infra__worktrees/bsky",
      "  vault-mcp  ~/.herdr/worktrees/infra/vault-mcp",
      "",
      "Kept: other (2)",
      "  feat/planning  no merged PR, commits not in origin/main",
      "  thread-yt76ui  open PR #205",
    ]);
  });

  it("leaves out empty groups, and prints nothing when nothing is kept", () => {
    expect(formatKeptBranches([], "/repo", "/home/me")).toEqual([]);
    expect(
      formatKeptBranches(
        [{ branch: branch("x"), safetyCheck: { safe: false, reason: "no merged PR" } }],
        "/repo",
        "/h",
      ),
    ).toEqual(["", "Kept: other (1)", "  x  no merged PR"]);
  });
});

describe("displayPath", () => {
  it("shows a path inside the repository relative to it", () => {
    expect(displayPath("/home/me/src/infra/.worktrees/ci", "/home/me/src/infra", "/home/me")).toBe(".worktrees/ci");
  });

  it("shows a path next to the repository with one ..", () => {
    expect(displayPath("/home/me/src/infra__worktrees/bsky", "/home/me/src/infra", "/home/me")).toBe(
      "../infra__worktrees/bsky",
    );
  });

  it("uses ~ for a path further away but under home", () => {
    expect(displayPath("/home/me/.herdr/worktrees/infra/x", "/home/me/src/infra", "/home/me")).toBe(
      "~/.herdr/worktrees/infra/x",
    );
  });

  it("keeps any other path absolute", () => {
    expect(displayPath("/private/tmp/wt", "/home/me/src/infra", "/home/me")).toBe("/private/tmp/wt");
    expect(displayPath("/private/tmp/wt", undefined, undefined)).toBe("/private/tmp/wt");
  });
});
