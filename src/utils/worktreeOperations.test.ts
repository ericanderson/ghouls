import {
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findChangeSince, parseLsofOutput, parseWorktreeList } from "./worktreeOperations.js";

describe("parseWorktreeList", () => {
  it("parses main, branch, detached, locked and prunable entries", () => {
    const stdout = [
      "worktree /repo",
      "HEAD 1111111111111111111111111111111111111111",
      "branch refs/heads/main",
      "",
      "worktree /repo/.worktrees/feat",
      "HEAD 2222222222222222222222222222222222222222",
      "branch refs/heads/feat/nested-name",
      "",
      "worktree /tmp/detached",
      "HEAD 3333333333333333333333333333333333333333",
      "detached",
      "",
      "worktree /tmp/locked",
      "HEAD 4444444444444444444444444444444444444444",
      "branch refs/heads/locked",
      "locked busy agent",
      "",
      "worktree /tmp/locked-no-reason",
      "HEAD 5555555555555555555555555555555555555555",
      "branch refs/heads/l2",
      "locked",
      "",
      "worktree /tmp/gone",
      "HEAD 6666666666666666666666666666666666666666",
      "branch refs/heads/gone",
      "prunable gitdir file points to non-existent location",
      "",
      "",
    ].join("\0");

    const entries = parseWorktreeList(stdout);

    expect(entries).toHaveLength(6);
    expect(entries[0]).toMatchObject({ path: "/repo", branch: "main", isMain: true });
    expect(entries[1]).toMatchObject({ path: "/repo/.worktrees/feat", branch: "feat/nested-name", isMain: false });
    expect(entries[2]).toMatchObject({ path: "/tmp/detached", detached: true });
    expect(entries[2].branch).toBeUndefined();
    expect(entries[3]).toMatchObject({ locked: true, lockedReason: "busy agent" });
    expect(entries[4]).toMatchObject({ locked: true, lockedReason: undefined });
    expect(entries[5]).toMatchObject({ prunable: true, locked: false });
  });

  it("parses a bare main repository", () => {
    const entries = parseWorktreeList(["worktree /repo.git", "bare", "", ""].join("\0"));
    expect(entries).toEqual([
      { path: "/repo.git", bare: true, detached: false, locked: false, prunable: false, isMain: true },
    ]);
  });

  it("keeps paths with spaces whole", () => {
    const entries = parseWorktreeList(["worktree /my repo/wt one", "HEAD abc", "detached", "", ""].join("\0"));
    expect(entries[0].path).toBe("/my repo/wt one");
  });

  it("rejects output that does not start with a worktree line", () => {
    expect(() => parseWorktreeList("HEAD abc\0")).toThrow("Unexpected git worktree list output");
  });
});

describe("parseLsofOutput", () => {
  it("pairs each working directory with its process", () => {
    const stdout = ["p101", "czsh", "fcwd", "n/repo/.worktrees/feat", "p202", "cnode", "fcwd", "n/Users/me", ""].join(
      "\n",
    );
    expect(parseLsofOutput(stdout)).toEqual([
      { pid: 101, command: "zsh", cwd: "/repo/.worktrees/feat" },
      { pid: 202, command: "node", cwd: "/Users/me" },
    ]);
  });

  it("returns nothing for empty output", () => {
    expect(parseLsofOutput("")).toEqual([]);
  });
});

describe("findChangeSince", () => {
  const HOUR = 60 * 60 * 1000;
  const NOW = Date.now();
  const OLD = (NOW - 200 * HOUR) / 1000;
  const RECENT = (NOW - HOUR) / 1000;
  const SINCE = NOW - 96 * HOUR;

  let root: string;

  const setOld = (...paths: string[]) => {
    for (const path of paths) {
      utimesSync(join(root, path), OLD, OLD);
    }
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ghouls-idle-")));
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    writeFileSync(join(root, "README.md"), "readme\n");
    writeFileSync(join(root, "src", "deep", "index.ts"), "code\n");
    setOld("README.md", "src/deep/index.ts", "src/deep", "src", ".");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds nothing when every file is older than the threshold", () => {
    expect(findChangeSince(root, SINCE)).toBeUndefined();
  });

  it("finds a recently modified file deep in the tree", () => {
    utimesSync(join(root, "src", "deep", "index.ts"), RECENT, RECENT);
    expect(findChangeSince(root, SINCE)).toBe(join("src", "deep", "index.ts"));
  });

  it("counts a folder whose entries changed", () => {
    utimesSync(join(root, "src"), RECENT, RECENT);
    expect(findChangeSince(root, SINCE)).toBe("src");
  });

  it("counts the worktree folder itself", () => {
    utimesSync(root, RECENT, RECENT);
    expect(findChangeSince(root, SINCE)).toBe(".");
  });

  it.each([".git", "node_modules", "target"])("ignores %s, at any depth", name => {
    for (const dir of [root, join(root, "src")]) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "touched"), "new\n");
      utimesSync(join(dir, name), RECENT, RECENT);
    }
    setOld("src", ".");
    expect(findChangeSince(root, SINCE)).toBeUndefined();
  });

  it("ignores a .git file, as in a linked worktree", () => {
    writeFileSync(join(root, ".git"), "gitdir: /elsewhere\n");
    setOld(".");
    expect(findChangeSince(root, SINCE)).toBeUndefined();
  });

  it("does not follow a symlink to a folder", () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "ghouls-idle-outside-")));
    try {
      writeFileSync(join(outside, "busy"), "recent\n");
      symlinkSync(outside, join(root, "link"));
      // The link itself is old; only the folder it points at changed
      lutimesSync(join(root, "link"), OLD, OLD);
      setOld(".");
      expect(findChangeSince(root, SINCE)).toBeUndefined();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("throws when the worktree folder is missing", () => {
    expect(() => findChangeSince(join(root, "missing"), SINCE)).toThrow();
  });
});
