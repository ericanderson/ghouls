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
import { parseLocalChanges, parseLsofOutput, parseWorktreeList, scanTree } from "./worktreeOperations.js";

describe("parseLocalChanges", () => {
  const status = (...entries: string[]) => entries.map(entry => `${entry}\0`).join("");

  it("is clean with no entries", () => {
    expect(parseLocalChanges("")).toEqual({ kind: "clean" });
  });

  it("collects paths when every entry is a tracked file deleted from the working tree", () => {
    expect(parseLocalChanges(status(" D .envrc", " D docker/stacks/a b.yml"))).toEqual({
      kind: "deleted-only",
      paths: [".envrc", "docker/stacks/a b.yml"],
    });
  });

  it.each([
    ["a staged deletion", "D  gone.txt"],
    ["a modification", " M file.txt"],
    ["an untracked file", "?? new.txt"],
    ["a staged addition", "A  added.txt"],
  ])("is dirty with %s among the deletions", (_, entry) => {
    expect(parseLocalChanges(status(" D .envrc", entry))).toEqual({ kind: "dirty" });
  });

  it("skips a rename's old path instead of reading it as an entry", () => {
    expect(parseLocalChanges(status("R  new.txt", "old.txt"))).toEqual({ kind: "dirty" });
  });
});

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

describe("scanTree", () => {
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

  const changed = (path: string) => ({ kind: "changed", path });

  it("finds nothing when every file is older than the threshold", () => {
    expect(scanTree(root, SINCE)).toBeUndefined();
  });

  it("finds a recently modified file deep in the tree", () => {
    utimesSync(join(root, "src", "deep", "index.ts"), RECENT, RECENT);
    expect(scanTree(root, SINCE)).toEqual(changed(join("src", "deep", "index.ts")));
  });

  it("counts a folder whose entries changed", () => {
    utimesSync(join(root, "src"), RECENT, RECENT);
    expect(scanTree(root, SINCE)).toEqual(changed("src"));
  });

  it("counts the worktree folder itself", () => {
    utimesSync(root, RECENT, RECENT);
    expect(scanTree(root, SINCE)).toEqual(changed("."));
  });

  it.each(["node_modules", "target"])("ignores %s, at any depth", name => {
    for (const dir of [root, join(root, "src")]) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "touched"), "new\n");
      utimesSync(join(dir, name), RECENT, RECENT);
    }
    setOld("src", ".");
    expect(scanTree(root, SINCE)).toBeUndefined();
  });

  it("ignores the worktree's own .git, file or folder", () => {
    writeFileSync(join(root, ".git"), "gitdir: /elsewhere\n");
    setOld(".");
    expect(scanTree(root, SINCE)).toBeUndefined();

    rmSync(join(root, ".git"));
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "index"), "new\n");
    utimesSync(join(root, ".git"), RECENT, RECENT);
    setOld(".");
    expect(scanTree(root, SINCE)).toBeUndefined();
  });

  it.each([
    ["a nested worktree or submodule (.git file)", (dir: string) => writeFileSync(join(dir, ".git"), "gitdir: /x\n")],
    ["a nested clone (.git folder)", (dir: string) => mkdirSync(join(dir, ".git"))],
  ])("reports %s, however old", (_, makeGit) => {
    const nested = join(root, "src", "deep");
    makeGit(nested);
    setOld("src/deep/.git", "src/deep", "src", ".");
    expect(scanTree(root, SINCE)).toEqual({ kind: "repository", path: join("src", "deep") });
  });

  it("does not follow a symlink to a folder", () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "ghouls-idle-outside-")));
    try {
      writeFileSync(join(outside, "busy"), "recent\n");
      symlinkSync(outside, join(root, "link"));
      // The link itself is old; only the folder it points at changed
      lutimesSync(join(root, "link"), OLD, OLD);
      setOld(".");
      expect(scanTree(root, SINCE)).toBeUndefined();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("throws when the worktree folder is missing", () => {
    expect(() => scanTree(join(root, "missing"), SINCE)).toThrow();
  });
});
