import { execaSync } from "execa";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequest } from "../OctokitPlus.js";
import { PromptCancelledError, promptWithCancel } from "../utils/promptWithCancel.js";
import { type ProcessInfo, removeWorktree } from "../utils/worktreeOperations.js";
import { PruneWorktrees } from "./PruneWorktrees.js";

// These tests run real git in throwaway repositories under the OS temp directory: a bare "origin" standing in for
// GitHub, an "upstream" clone where pull requests get merged, and the user's clone with its worktrees. Only the
// GitHub API, the clock and the process list are faked.

vi.mock("../utils/promptWithCancel.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../utils/promptWithCancel.js")>()),
  promptWithCancel: vi.fn(),
}));

const HOUR = 60 * 60 * 1000;
/** Runs pretend this much time has passed, so files written by the test count as idle */
const HOURS_LATER = 100;

let root: string;
let origin: string;
let upstream: string;
let clone: string;
let defaultBranch: string;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

const git = (cwd: string, ...args: string[]) =>
  execaSync(
    "git",
    ["-c", "user.name=ghouls-test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd },
  ).stdout.trim();

const commitFile = (cwd: string, name: string, content = `${name}\n`) => {
  writeFileSync(join(cwd, name), content);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", `add ${name}`);
  return git(cwd, "rev-parse", "HEAD");
};

const setupRepos = (branch: string) => {
  defaultBranch = branch;
  root = realpathSync(mkdtempSync(join(tmpdir(), "ghouls-worktrees-")));
  origin = join(root, "origin.git");
  upstream = join(root, "upstream");
  clone = join(root, "clone");

  git(root, "init", "-q", "--bare", "-b", branch, origin);
  git(root, "clone", "-q", origin, upstream);
  commitFile(upstream, "base.txt");
  git(upstream, "push", "-q", "origin", branch);
  git(root, "clone", "-q", origin, clone);
};

/** A worktree of the user's clone on a new branch, with one commit of its own unless `commit` is false */
const addWorktree = (name: string, { commit = true, start = defaultBranch } = {}) => {
  const path = join(root, "worktrees", name);
  git(clone, "worktree", "add", "-q", "-b", name, path, start);
  const head = commit ? commitFile(path, `${name}.txt`) : git(path, "rev-parse", "HEAD");
  return { path, head };
};

/** Pushes a worktree's branch and merges it on "GitHub", the way the merge button would */
const mergeOnGitHub = (worktreePath: string, branch: string, how: "merge" | "squash") => {
  git(worktreePath, "push", "-q", "origin", branch);
  git(upstream, "pull", "-q", "--ff-only", "origin", defaultBranch);
  git(upstream, "fetch", "-q", "origin", branch);
  if (how === "merge") {
    git(upstream, "merge", "-q", "--no-ff", "-m", `Merge ${branch}`, "FETCH_HEAD");
  } else {
    git(upstream, "merge", "-q", "--squash", "FETCH_HEAD");
    git(upstream, "commit", "-q", "-m", `${branch} (squashed)`);
  }
  git(upstream, "push", "-q", "origin", defaultBranch);
};

const mergedPR = (number: number, ref: string, sha: string) =>
  ({
    number,
    state: "closed",
    head: { ref, sha, label: `owner:${ref}`, repo: null },
    merged_at: "2026-11-01T00:00:00Z",
    merge_commit_sha: "f".repeat(40),
  }) as PullRequest;

interface RunOptions {
  dryRun?: boolean;
  force?: boolean;
  pullRequests?: PullRequest[];
  processes?: ProcessInfo[];
  cwd?: string;
}

const runGhouls = ({ dryRun = false, force = true, pullRequests = [], processes = [], cwd = clone }: RunOptions = {}) =>
  new PruneWorktrees(
    {
      getDefaultBranch: async () => defaultBranch,
      getPullRequests: async function*() {
        yield* pullRequests;
      },
    } as any,
    dryRun,
    force,
    "owner",
    "repo",
    { cwd, now: () => Date.now() + HOURS_LATER * HOUR, listProcesses: () => processes },
  ).perform();

const stdout = () => logSpy.mock.calls.map((call: unknown[]) => call.join(" ")).join("\n");
const listedWorktrees = () =>
  git(clone, "worktree", "list", "--porcelain")
    .split("\n")
    .filter(line => line.startsWith("worktree "))
    .map(line => line.slice("worktree ".length));

describe("ghouls worktrees with real git", () => {
  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(promptWithCancel).mockReset();
    setupRepos("main");
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });

  it("removes a worktree merged with a merge commit, and keeps its branch and the main worktree", async () => {
    const { path } = addWorktree("feat-merged");
    mergeOnGitHub(path, "feat-merged", "merge");

    await runGhouls();

    expect(existsSync(path)).toBe(false);
    expect(listedWorktrees()).toEqual([clone]);
    expect(git(clone, "branch", "--list", "feat-merged")).toContain("feat-merged");
    expect(stdout()).toContain(`💀 Removed: ${path} (feat-merged)`);
    expect(stdout()).toContain(`  - ${clone} (main, main worktree)`);
    expect(stdout()).toContain("👻 Successfully removed: 1 worktree");
  });

  it("finds a merge it only learns about by fetching origin", async () => {
    const { path } = addWorktree("feat-fetched");
    mergeOnGitHub(path, "feat-fetched", "merge");
    // The clone has not fetched since the merge
    expect(git(clone, "branch", "-r", "--contains", git(path, "rev-parse", "HEAD"))).not.toContain("origin/main");

    await runGhouls();

    expect(existsSync(path)).toBe(false);
  });

  it("removes a squash-merged worktree whose HEAD is the merged PR's head", async () => {
    const { path, head } = addWorktree("feat-squash");
    mergeOnGitHub(path, "feat-squash", "squash");

    await runGhouls({ pullRequests: [mergedPR(7, "feat-squash", head)] });

    expect(existsSync(path)).toBe(false);
    expect(stdout()).toContain(`💀 Removed: ${path} (feat-squash, PR #7)`);
  });

  it("keeps a squash-merged worktree with a commit made after the PR merged", async () => {
    const { path, head } = addWorktree("feat-more");
    mergeOnGitHub(path, "feat-more", "squash");
    commitFile(path, "after-merge.txt");

    await runGhouls({ pullRequests: [mergedPR(8, "feat-more", head)] });

    expect(existsSync(path)).toBe(true);
    expect(stdout()).toContain(`  - ${path} (feat-more, PR #8, commits added after the PR merged)`);
  });

  it("keeps a fresh worktree on the default branch, even though it looks merged", async () => {
    const { path } = addWorktree("fresh", { commit: false });

    await runGhouls();

    expect(existsSync(path)).toBe(true);
    expect(stdout()).toContain(`  - ${path} (fresh, no commits of its own)`);
    expect(stdout()).toContain("No worktrees are safe to remove.");
  });

  it("keeps a merged worktree with untracked files", async () => {
    const { path } = addWorktree("dirty");
    mergeOnGitHub(path, "dirty", "merge");
    writeFileSync(join(path, "notes.txt"), "unsaved work\n");

    await runGhouls();

    expect(existsSync(join(path, "notes.txt"))).toBe(true);
    expect(stdout()).toContain(`  - ${path} (dirty, uncommitted changes)`);
  });

  it("restores deleted tracked files and removes a merged worktree whose only changes they are", async () => {
    const { path } = addWorktree("deleted-only");
    mkdirSync(join(path, "sub dir"));
    commitFile(path, "sub dir/also.txt");
    mergeOnGitHub(path, "deleted-only", "merge");
    rmSync(join(path, "base.txt"));
    rmSync(join(path, "sub dir"), { recursive: true });
    // git itself refuses this worktree
    expect(
      execaSync("git", ["worktree", "remove", path], { cwd: clone, reject: false }).stderr,
    ).toContain("contains modified or untracked files");

    await runGhouls();

    expect(existsSync(path)).toBe(false);
    expect(stdout()).toContain(`💀 Removed: ${path} (deleted-only, 2 deleted files restored first)`);
  });

  it("keeps a deleted-files worktree when an ignored folder sits where a deleted file was, and restores nothing", async () => {
    // "notes" is a tracked file; a folder of that name is ignored
    const { path } = addWorktree("dir-in-the-way", { commit: false });
    writeFileSync(join(path, ".gitignore"), "notes/\n");
    writeFileSync(join(path, "notes"), "tracked\n");
    git(path, "add", ".gitignore", "notes");
    git(path, "commit", "-q", "-m", "track notes");
    mergeOnGitHub(path, "dir-in-the-way", "merge");
    // The file is replaced by an ignored folder holding the only copy of something
    rmSync(join(path, "notes"));
    mkdirSync(join(path, "notes"));
    writeFileSync(join(path, "notes", "private.txt"), "only copy\n");
    expect(git(path, "status", "--porcelain")).toBe("D notes");

    await runGhouls();

    expect(existsSync(join(path, "notes", "private.txt"))).toBe(true);
    expect(stdout()).toContain(`  - ${path} (dir-in-the-way, deleted file notes has something else in its place)`);
  });

  it("keeps a worktree whose only change is a deleted submodule, and restores nothing", async () => {
    const lib = join(root, "lib");
    git(root, "init", "-q", "-b", "main", lib);
    commitFile(lib, "lib.txt");
    const { path } = addWorktree("with-submodule", { commit: false });
    git(path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "sub");
    git(path, "commit", "-q", "-m", "add submodule");
    mergeOnGitHub(path, "with-submodule", "merge");
    rmSync(join(path, "sub"), { recursive: true, force: true });

    await runGhouls();

    expect(existsSync(join(path, "sub"))).toBe(false);
    expect(stdout()).toContain(`  - ${path} (with-submodule, deleted submodule sub)`);
  });

  it("refuses to restore at removal time when the deletions are no longer the ones checked", () => {
    const { path, head } = addWorktree("changed-deletions");
    rmSync(join(path, "base.txt"));
    rmSync(join(path, "changed-deletions.txt"));

    // Checked when only base.txt was deleted; a second deletion appeared since
    expect(() => removeWorktree(clone, path, head, ["base.txt"])).toThrow(
      "its uncommitted changes changed since it was checked",
    );
    expect(existsSync(join(path, "base.txt"))).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  it("keeps a merged worktree with a staged deletion as well as unstaged ones", async () => {
    const { path } = addWorktree("staged-delete");
    mergeOnGitHub(path, "staged-delete", "merge");
    rmSync(join(path, "base.txt"));
    git(path, "rm", "-q", "staged-delete.txt");

    await runGhouls();

    expect(existsSync(path)).toBe(true);
    expect(stdout()).toContain(`  - ${path} (staged-delete, uncommitted changes)`);
  });

  it("keeps a deleted-files worktree that got an untracked file while the prompt was open, deleting nothing", async () => {
    const { path } = addWorktree("deleted-then-new");
    mergeOnGitHub(path, "deleted-then-new", "merge");
    rmSync(join(path, "base.txt"));
    vi.mocked(promptWithCancel).mockImplementation(async (questions: any) => {
      writeFileSync(join(path, "new-work.txt"), "new\n");
      return { selected: questions[0].choices.map((choice: any) => choice.value) };
    });

    await runGhouls({ force: false });

    expect(existsSync(join(path, "new-work.txt"))).toBe(true);
    // Nothing was restored either: the deletion is left as the user made it
    expect(existsSync(join(path, "base.txt"))).toBe(false);
    expect(stdout()).toContain(
      `  Keeping ${path} (deleted-then-new, uncommitted changes): changed while the selection was open`,
    );
  });

  it("keeps a merged worktree that is locked", async () => {
    const { path } = addWorktree("locked");
    mergeOnGitHub(path, "locked", "merge");
    git(clone, "worktree", "lock", "--reason", "agent at work", path);

    await runGhouls();

    expect(existsSync(path)).toBe(true);
    expect(stdout()).toContain(`  - ${path} (locked, locked: agent at work)`);
  });

  it("keeps a merged worktree with a file changed in the last 96 hours", async () => {
    const { path } = addWorktree("recent");
    mkdirSync(join(path, "src"));
    commitFile(path, join("src", "wip.ts"));
    mergeOnGitHub(path, "recent", "merge");
    // One hour before the pretend "now"
    const recent = (Date.now() + (HOURS_LATER - 1) * HOUR) / 1000;
    utimesSync(join(path, "src", "wip.ts"), recent, recent);

    await runGhouls();

    expect(existsSync(path)).toBe(true);
    expect(stdout()).toContain(`  - ${path} (recent, changed in the last 96h (${join("src", "wip.ts")}))`);
  });

  it("ignores recent changes inside node_modules and target", async () => {
    const { path } = addWorktree("built");
    // Ignored by git, so the worktree stays clean
    commitFile(path, ".gitignore", "node_modules/\ntarget/\n");
    mergeOnGitHub(path, "built", "merge");
    const recent = (Date.now() + (HOURS_LATER - 1) * HOUR) / 1000;
    for (const dir of ["node_modules", "target"]) {
      mkdirSync(join(path, dir));
      writeFileSync(join(path, dir, "output"), "built\n");
      utimesSync(join(path, dir, "output"), recent, recent);
      utimesSync(join(path, dir), recent, recent);
    }

    await runGhouls();

    expect(existsSync(path)).toBe(false);
  });

  it("keeps an unmerged worktree", async () => {
    const { path } = addWorktree("unmerged");

    await runGhouls();

    expect(existsSync(path)).toBe(true);
    expect(stdout()).toContain(`  - ${path} (unmerged, not merged)`);
  });

  it("keeps a merged worktree a process is using", async () => {
    const { path } = addWorktree("busy");
    mergeOnGitHub(path, "busy", "merge");

    await runGhouls({ processes: [{ pid: 4242, command: "zsh", cwd: join(path, "src") }] });

    expect(existsSync(path)).toBe(true);
    expect(stdout()).toContain(`  - ${path} (busy, in use by zsh (pid 4242))`);
  });

  it("keeps the worktree ghouls runs in", async () => {
    const { path } = addWorktree("here");
    mergeOnGitHub(path, "here", "merge");

    await runGhouls({ cwd: path });

    expect(existsSync(path)).toBe(true);
    expect(stdout()).toContain(`  - ${path} (here, current directory)`);
  });

  it("removes a merged worktree with a detached HEAD", async () => {
    const { path } = addWorktree("to-detach");
    mergeOnGitHub(path, "to-detach", "merge");
    git(path, "switch", "-q", "--detach");

    await runGhouls();

    expect(existsSync(path)).toBe(false);
    expect(stdout()).toContain(`💀 Removed: ${path} (detached)`);
  });

  it("reports and prunes an entry whose folder is gone", async () => {
    const { path } = addWorktree("gone");
    rmSync(path, { recursive: true, force: true });

    await runGhouls();

    expect(listedWorktrees()).toEqual([clone]);
    expect(stdout()).toContain("Found 1 stale worktree entry whose folder is gone:");
    expect(stdout()).toContain(`  💀 Pruned: ${path} (gone, folder already gone)`);
    expect(stdout()).toContain("Pruned: 1 stale worktree entry");
  });

  it("never lists the main worktree as removable, even when it is merged", async () => {
    // The main worktree sits on the default branch, which is trivially an ancestor of origin's
    addWorktree("other", { commit: false });

    await runGhouls();

    expect(stdout()).toContain(`  - ${clone} (main, main worktree)`);
    expect(existsSync(clone)).toBe(true);
  });

  it("removes and prunes nothing in a dry run", async () => {
    const merged = addWorktree("feat-dry");
    mergeOnGitHub(merged.path, "feat-dry", "merge");
    const gone = addWorktree("gone-dry");
    rmSync(gone.path, { recursive: true, force: true });

    await runGhouls({ dryRun: true, force: false });

    expect(existsSync(merged.path)).toBe(true);
    expect(listedWorktrees()).toEqual([clone, merged.path, gone.path]);
    expect(promptWithCancel).not.toHaveBeenCalled();
    expect(stdout()).toContain(`[DRY RUN] Would remove: ${merged.path} (feat-dry)`);
    expect(stdout()).toContain(`[DRY RUN] Would prune: ${gone.path} (gone-dry, folder already gone)`);
    expect(stdout()).toContain("Would remove: 1 worktree");
  });

  it("stops without removing anything when git fetch origin fails", async () => {
    const { path } = addWorktree("feat-offline");
    mergeOnGitHub(path, "feat-offline", "merge");
    git(clone, "fetch", "-q", "origin");
    git(clone, "remote", "set-url", "origin", join(root, "missing.git"));

    await expect(runGhouls()).rejects.toThrow("git fetch origin failed");

    expect(existsSync(path)).toBe(true);
  });

  it("removes only the worktrees selected in the prompt", async () => {
    const first = addWorktree("first");
    mergeOnGitHub(first.path, "first", "merge");
    const second = addWorktree("second");
    mergeOnGitHub(second.path, "second", "merge");
    vi.mocked(promptWithCancel).mockImplementation(async (questions: any) => {
      const [{ choices }] = questions;
      expect(choices.map((choice: any) => choice.name)).toEqual([`${first.path} (first)`, `${second.path} (second)`]);
      expect(choices.every((choice: any) => choice.checked)).toBe(true);
      return { selected: [choices[1].value] };
    });

    await runGhouls({ force: false });

    expect(existsSync(first.path)).toBe(true);
    expect(existsSync(second.path)).toBe(false);
  });

  it("removes nothing when the prompt is cancelled", async () => {
    const { path } = addWorktree("cancelled");
    mergeOnGitHub(path, "cancelled", "merge");
    vi.mocked(promptWithCancel).mockRejectedValue(new PromptCancelledError("escape"));

    await expect(runGhouls({ force: false })).rejects.toBeInstanceOf(PromptCancelledError);

    expect(existsSync(path)).toBe(true);
  });

  it("checks again after the prompt, and keeps a worktree that changed while it was open", async () => {
    const { path } = addWorktree("changed");
    mergeOnGitHub(path, "changed", "merge");
    vi.mocked(promptWithCancel).mockImplementation(async (questions: any) => {
      // Someone starts working in it while the prompt is open
      writeFileSync(join(path, "new-work.txt"), "new\n");
      return { selected: questions[0].choices.map((choice: any) => choice.value) };
    });

    await runGhouls({ force: false });

    expect(existsSync(join(path, "new-work.txt"))).toBe(true);
    expect(stdout()).toContain(
      `  Keeping ${path} (changed, uncommitted changes): changed while the selection was open`,
    );
    expect(stdout()).toContain("Kept: 2");
  });

  it("keeps a worktree whose HEAD moved while the prompt was open", async () => {
    const { path } = addWorktree("moved");
    mergeOnGitHub(path, "moved", "merge");
    vi.mocked(promptWithCancel).mockImplementation(async (questions: any) => {
      commitFile(path, "late.txt");
      return { selected: questions[0].choices.map((choice: any) => choice.value) };
    });

    await runGhouls({ force: false });

    expect(existsSync(path)).toBe(true);
    expect(stdout()).toContain(`  Keeping ${path} (moved, not merged): changed while the selection was open`);
  });

  it("keeps a worktree that a process started using while the prompt was open", async () => {
    const { path } = addWorktree("entered");
    mergeOnGitHub(path, "entered", "merge");
    const processes: ProcessInfo[] = [];
    vi.mocked(promptWithCancel).mockImplementation(async (questions: any) => {
      processes.push({ pid: 77, command: "zsh", cwd: path });
      return { selected: questions[0].choices.map((choice: any) => choice.value) };
    });

    await runGhouls({ force: false, processes });

    expect(existsSync(path)).toBe(true);
    expect(stdout()).toContain(
      `  Keeping ${path} (entered, in use by zsh (pid 77)): changed while the selection was open`,
    );
  });

  it("keeps a merged worktree that holds a dirty worktree in an ignored folder, and so the dirty one too", async () => {
    const outer = addWorktree("outer", { commit: false });
    writeFileSync(join(outer.path, ".gitignore"), ".claude/\n");
    git(outer.path, "add", ".gitignore");
    git(outer.path, "commit", "-q", "-m", "ignore .claude");
    mergeOnGitHub(outer.path, "outer", "merge");

    const innerPath = join(outer.path, ".claude", "worktrees", "inner");
    git(clone, "worktree", "add", "-q", "-b", "inner", innerPath, defaultBranch);
    writeFileSync(join(innerPath, "wip.txt"), "unsaved work\n");
    // The outer worktree's own status stays clean: the nested one sits in an ignored folder
    expect(git(outer.path, "status", "--porcelain")).toBe("");

    await runGhouls();

    expect(existsSync(join(innerPath, "wip.txt"))).toBe(true);
    expect(existsSync(outer.path)).toBe(true);
    expect(stdout()).toContain(`  - ${outer.path} (outer, contains worktree ${innerPath})`);
  });

  it("keeps a merged worktree with another clone in an ignored folder", async () => {
    const { path } = addWorktree("holds-clone", { commit: false });
    writeFileSync(join(path, ".gitignore"), "vendor/\n");
    git(path, "add", ".gitignore");
    git(path, "commit", "-q", "-m", "ignore vendor");
    mergeOnGitHub(path, "holds-clone", "merge");
    git(root, "clone", "-q", origin, join(path, "vendor", "lib"));

    await runGhouls();

    expect(existsSync(join(path, "vendor", "lib"))).toBe(true);
    expect(stdout()).toContain(`  - ${path} (holds-clone, contains a git repository (${join("vendor", "lib")}))`);
  });

  it("keeps a detached worktree whose HEAD history holds a commit nothing else reaches", async () => {
    const { path, head } = addWorktree("detached-work");
    mergeOnGitHub(path, "detached-work", "merge");
    git(path, "switch", "-q", "--detach");
    const orphan = commitFile(path, "detached-only.txt");
    // Back to the merged commit: the work commit is now reachable only from this worktree's reflog
    git(path, "switch", "-q", "--detach", head);

    await runGhouls();

    expect(existsSync(path)).toBe(true);
    expect(git(clone, "cat-file", "-t", orphan)).toBe("commit");
    expect(stdout()).toContain(`  - ${path} (detached, commits only in its HEAD history (detached HEAD))`);
  });

  it("finds a process in a worktree whose path was typed in another letter case", async () => {
    addWorktree("first");
    const typed = join(root, "WORKTREES", "typed-case");
    // Only meaningful on a case-insensitive file system, such as macOS's default
    if (!existsSync(join(root, "WORKTREES"))) {
      return;
    }
    git(clone, "worktree", "add", "-q", "-b", "typed-case", typed, defaultBranch);
    commitFile(typed, "typed.txt");
    mergeOnGitHub(typed, "typed-case", "merge");
    const onDisk = join(root, "worktrees", "typed-case");

    // lsof reports the case on disk
    await runGhouls({ processes: [{ pid: 88, command: "sleep", cwd: onDisk }] });

    expect(existsSync(onDisk)).toBe(true);
    expect(stdout()).toContain("in use by sleep (pid 88)");
  });

  it("says so when there are no worktrees besides the main one", async () => {
    await runGhouls();

    expect(stdout()).toContain("No worktrees found besides the main one.");
  });
});

describe("ghouls worktrees with a default branch other than main", () => {
  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    setupRepos("trunk");
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });

  it("checks against origin's default branch as GitHub reports it", async () => {
    const merged = addWorktree("feat-trunk");
    mergeOnGitHub(merged.path, "feat-trunk", "merge");
    const fresh = addWorktree("fresh-trunk", { commit: false });

    await runGhouls();

    expect(existsSync(merged.path)).toBe(false);
    expect(stdout()).toContain(`  - ${fresh.path} (fresh-trunk, no commits of its own)`);
  });
});
