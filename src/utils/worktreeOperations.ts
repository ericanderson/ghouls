import { execaSync } from "execa";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import type { LocalChanges, TreeFinding } from "./worktreeSafetyChecks.js";

/**
 * One entry of `git worktree list --porcelain`.
 */
export interface WorktreeEntry {
  /** The path git reports */
  path: string;
  /** The path with symlinks resolved (the same as `path` when the folder is gone) */
  realPath: string;
  /** The commit checked out, absent for a bare repository */
  head?: string;
  /** The branch checked out, without `refs/heads/`; absent for a detached HEAD */
  branch?: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  lockedReason?: string;
  /** The folder is gone, so `git worktree prune` would clear the entry */
  prunable: boolean;
  /** The first entry git lists: the main checkout, never removed */
  isMain: boolean;
}

/**
 * A process and the directory it runs in.
 */
export interface ProcessInfo {
  pid: number;
  command: string;
  cwd: string;
}

/** Folder names the idle scan never looks into, at any depth */
const IDLE_SCAN_SKIPPED_NAMES = new Set([".git", "node_modules", "target"]);

/**
 * The path with symlinks resolved and, on a case-insensitive file system such as macOS's, in the letter case on disk:
 * lsof reports that case, so a path typed in another case must not slip past the "in use" check.
 * `realpathSync.native` does this; the JavaScript `realpathSync` keeps the typed case.
 */
export const toRealPath = (path: string) => (existsSync(path) ? realpathSync.native(path) : path);

/**
 * Parses `git worktree list --porcelain -z`: NUL-terminated fields, with an empty field between entries.
 * The first entry is the main worktree.
 */
export function parseWorktreeList(stdout: string): Omit<WorktreeEntry, "realPath">[] {
  const entries: Omit<WorktreeEntry, "realPath">[] = [];
  let current: Omit<WorktreeEntry, "realPath"> | undefined;

  for (const field of stdout.split("\0")) {
    if (field === "") {
      current = undefined;
      continue;
    }

    const space = field.indexOf(" ");
    const key = space === -1 ? field : field.slice(0, space);
    const value = space === -1 ? undefined : field.slice(space + 1);

    if (key === "worktree") {
      current = {
        path: value ?? "",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        isMain: entries.length === 0,
      };
      entries.push(current);
      continue;
    }

    if (!current) {
      throw new Error(`Unexpected git worktree list output: ${JSON.stringify(field)}`);
    }

    switch (key) {
      case "HEAD":
        current.head = value;
        break;
      case "branch":
        current.branch = value?.replace(/^refs\/heads\//, "");
        break;
      case "detached":
        current.detached = true;
        break;
      case "bare":
        current.bare = true;
        break;
      case "locked":
        current.locked = true;
        current.lockedReason = value;
        break;
      case "prunable":
        current.prunable = true;
        break;
        // Fields added by future git versions are ignored
    }
  }

  return entries;
}

/**
 * Lists the repository's worktrees, main worktree first. Entries that resolve to the same folder are listed once.
 */
export function listWorktrees(cwd: string): WorktreeEntry[] {
  const { stdout, stderr, exitCode } = execaSync("git", ["worktree", "list", "--porcelain", "-z"], {
    cwd,
    timeout: 10000,
    reject: false,
  });

  if (exitCode !== 0) {
    throw new Error(`Failed to list worktrees: ${stderr.trim() || `git exited with ${exitCode}`}`);
  }

  const seen = new Set<string>();
  const entries: WorktreeEntry[] = [];
  for (const entry of parseWorktreeList(stdout)) {
    const realPath = toRealPath(entry.path);
    if (seen.has(realPath)) {
      continue;
    }
    seen.add(realPath);
    entries.push({ ...entry, realPath });
  }
  return entries;
}

/**
 * Runs `git fetch origin`, so the merge checks compare against the current default branch.
 * Throws if the fetch fails.
 */
export function fetchOrigin(cwd: string): void {
  const { stderr, exitCode, failed } = execaSync("git", ["fetch", "--quiet", "origin"], {
    cwd,
    timeout: 120000,
    reject: false,
  });

  if (failed || exitCode !== 0) {
    throw new Error(`git fetch origin failed: ${stderr.trim() || `git exited with ${exitCode}`}`);
  }
}

/**
 * Returns the commit a ref points at, or undefined when the ref does not exist.
 */
export function resolveCommit(cwd: string, ref: string): string | undefined {
  const { stdout, exitCode } = execaSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd,
    timeout: 5000,
    reject: false,
  });
  return exitCode === 0 && stdout.trim() ? stdout.trim() : undefined;
}

/**
 * Whether `sha` is an ancestor of (or the same commit as) `ref`.
 */
export function isAncestor(cwd: string, sha: string, ref: string): boolean {
  const { stderr, exitCode } = execaSync("git", ["merge-base", "--is-ancestor", sha, ref], {
    cwd,
    timeout: 10000,
    reject: false,
  });

  if (exitCode === 0) {
    return true;
  }
  if (exitCode === 1) {
    return false;
  }
  throw new Error(stderr.trim() || `git merge-base exited with ${exitCode}`);
}

/**
 * The commits on `ref`'s first-parent line: the commits the branch itself moved through, not the ones merged into it.
 */
export function getFirstParentCommits(cwd: string, ref: string): Set<string> {
  const { stdout, stderr, exitCode } = execaSync("git", ["rev-list", "--first-parent", ref], {
    cwd,
    timeout: 60000,
    reject: false,
  });

  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `git rev-list exited with ${exitCode}`);
  }
  return new Set(stdout.split("\n").map(line => line.trim()).filter(Boolean));
}

/**
 * Parses `git status --porcelain=v1 -z`: each entry is "XY path", and a rename or copy is followed by its old path as
 * a separate field. Returns `deleted-only` when every entry is ` D` (deleted from the working tree, not staged).
 */
export function parseLocalChanges(stdout: string): LocalChanges {
  const fields = stdout.split("\0");
  const deleted: string[] = [];
  let entries = 0;

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field === "") {
      continue;
    }
    entries++;
    const status = field.slice(0, 2);
    if (status.includes("R") || status.includes("C")) {
      i++; // skip the old path
    }
    if (status === " D") {
      deleted.push(field.slice(3));
    }
  }

  if (entries === 0) {
    return { kind: "clean" };
  }
  return deleted.length === entries ? { kind: "deleted-only", paths: deleted } : { kind: "dirty" };
}

/**
 * A worktree's modified, staged, deleted and untracked files, from `git status`. Ignored files don't count.
 */
export function readLocalChanges(worktreePath: string): LocalChanges {
  const { stdout, stderr, exitCode } = execaSync(
    "git",
    ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
    { cwd: worktreePath, timeout: 30000, reject: false },
  );

  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `git status exited with ${exitCode}`);
  }
  const changes = parseLocalChanges(stdout);
  if (changes.kind !== "deleted-only") {
    return changes;
  }

  // Restoring must neither overwrite anything nor be wasted: something now sitting where a deleted file was (say an
  // ignored folder) would be replaced, and a deleted submodule makes `git worktree remove` refuse after the restore
  const inTheWay = changes.paths.find(path => pathExists(join(worktreePath, path)));
  if (inTheWay !== undefined) {
    return { kind: "dirty", reason: `deleted file ${inTheWay} has something else in its place` };
  }
  const submodule = findSubmodule(worktreePath, changes.paths);
  if (submodule !== undefined) {
    return { kind: "dirty", reason: `deleted submodule ${submodule}` };
  }
  return changes;
}

const pathExists = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * The first of `paths` that HEAD records as a submodule (a gitlink, mode 160000), if any.
 */
function findSubmodule(worktreePath: string, paths: string[]): string | undefined {
  const { stdout, stderr, exitCode } = execaSync("git", ["ls-tree", "-r", "-z", "HEAD"], {
    cwd: worktreePath,
    timeout: 30000,
    reject: false,
  });
  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `git ls-tree exited with ${exitCode}`);
  }
  const wanted = new Set(paths);
  for (const entry of stdout.split("\0")) {
    // "<mode> <type> <object>\t<path>"
    const tab = entry.indexOf("\t");
    if (tab !== -1 && entry.startsWith("160000 ") && wanted.has(entry.slice(tab + 1))) {
      return entry.slice(tab + 1);
    }
  }
  return undefined;
}

/**
 * Restores exactly these tracked files from HEAD into the working tree. The paths are literal (no pattern matching),
 * passed NUL-separated on stdin.
 */
export function restoreDeletedFiles(worktreePath: string, paths: string[]): void {
  const { stderr, exitCode } = execaSync(
    "git",
    [
      "--literal-pathspecs",
      "restore",
      "--source=HEAD",
      "--worktree",
      "--pathspec-from-file=-",
      "--pathspec-file-nul",
    ],
    { cwd: worktreePath, input: paths.join("\0"), timeout: 60000, reject: false },
  );

  if (exitCode !== 0) {
    throw new Error(`could not restore deleted files: ${stderr.trim() || `git restore exited with ${exitCode}`}`);
  }
}

/**
 * Whether the worktree's HEAD reflog reaches a commit that no ref and no worktree's HEAD reaches (`--all`), for
 * example a commit made on a detached HEAD and then left behind by a checkout. Removing the worktree deletes that
 * reflog, and with it the only way back to the commit.
 */
export function hasCommitsOnlyInHeadHistory(worktreePath: string): boolean {
  const reflog = execaSync("git", ["log", "--walk-reflogs", "--format=%H", "HEAD"], {
    cwd: worktreePath,
    timeout: 30000,
    reject: false,
  });
  if (reflog.exitCode !== 0) {
    throw new Error(reflog.stderr.trim() || `git log --walk-reflogs exited with ${reflog.exitCode}`);
  }

  const commits = [...new Set(reflog.stdout.split("\n").map(line => line.trim()).filter(Boolean))];
  if (commits.length === 0) {
    return false;
  }

  // Through stdin, so a long reflog can't overflow the command line; --stdin takes --not and --all too
  const unreachable = execaSync("git", ["rev-list", "--max-count=1", "--stdin"], {
    cwd: worktreePath,
    input: [...commits, "--not", "--all", ""].join("\n"),
    timeout: 60000,
    reject: false,
  });
  if (unreachable.exitCode !== 0) {
    throw new Error(unreachable.stderr.trim() || `git rev-list exited with ${unreachable.exitCode}`);
  }
  return unreachable.stdout.trim() !== "";
}

/**
 * Walks `root` and returns the first thing that stops its removal, with its path relative to `root`:
 * - `changed`: a file or folder modified after `sinceMs`;
 * - `repository`: a `.git` file or folder below the top, that is another repository, worktree or submodule, which
 *   `git worktree remove` would delete with it.
 * Undefined when there is neither. Folders named `node_modules` or `target` are skipped at any depth, and symlinks
 * are not followed.
 */
export function scanTree(root: string, sinceMs: number): TreeFinding | undefined {
  if (lstatSync(root).mtimeMs > sinceMs) {
    return { kind: "changed", path: "." };
  }

  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      if (dirent.name === ".git" && dir !== root) {
        return { kind: "repository", path: relative(root, dir) };
      }
      if (IDLE_SCAN_SKIPPED_NAMES.has(dirent.name)) {
        continue;
      }
      const fullPath = join(dir, dirent.name);
      if (lstatSync(fullPath).mtimeMs > sinceMs) {
        return { kind: "changed", path: relative(root, fullPath) };
      }
      // A symlink to a folder is not a directory here, so it is never followed
      if (dirent.isDirectory()) {
        pending.push(fullPath);
      }
    }
  }
  return undefined;
}

/**
 * Parses `lsof -F pcn` output: `p<pid>` and `c<command>` lines start a process, `n<name>` lines name its files.
 */
export function parseLsofOutput(stdout: string): ProcessInfo[] {
  const processes: ProcessInfo[] = [];
  let pid = 0;
  let command = "";

  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      command = "";
    } else if (line.startsWith("c")) {
      command = line.slice(1);
    } else if (line.startsWith("n") && pid) {
      processes.push({ pid, command, cwd: line.slice(1) });
    }
  }
  return processes;
}

/**
 * Lists the working directory of every process lsof can see. Without root, that is only the user's own processes.
 * Throws if lsof cannot run.
 */
export function listProcessWorkingDirectories(): ProcessInfo[] {
  const result = execaSync("lsof", ["-a", "-d", "cwd", "-F", "pcn"], {
    timeout: 30000,
    reject: false,
  });

  if (result.exitCode === undefined) {
    throw new Error(`lsof could not run: ${result.shortMessage ?? "unknown error"}`);
  }

  // lsof exits 1 when it could not inspect some process, but still lists the rest
  if (result.exitCode !== 0 && !result.stdout.trim()) {
    throw new Error(`lsof failed: ${result.stderr.trim() || `lsof exited with ${result.exitCode}`}`);
  }

  return parseLsofOutput(result.stdout);
}

/**
 * Returns the commit a worktree has checked out.
 */
export function getWorktreeHead(worktreePath: string): string {
  const { stdout, stderr, exitCode } = execaSync("git", ["rev-parse", "HEAD"], {
    cwd: worktreePath,
    timeout: 5000,
    reject: false,
  });

  if (exitCode !== 0 || !stdout.trim()) {
    throw new Error(stderr.trim() || `git rev-parse exited with ${exitCode}`);
  }
  return stdout.trim();
}

/**
 * Removes a worktree with plain `git worktree remove`, never `--force`, so git still refuses one that is dirty, has
 * untracked files or is locked. Checks first that the worktree still has `expectedHead` checked out, so a commit made
 * since the checks ran is not removed with it.
 */
export function removeWorktree(
  cwd: string,
  worktreePath: string,
  expectedHead: string,
  restore: string[] = [],
): void {
  const currentHead = getWorktreeHead(worktreePath);
  if (currentHead !== expectedHead) {
    throw new Error(
      `HEAD moved to ${currentHead.slice(0, 7)} since it was checked (was ${expectedHead.slice(0, 7)})`,
    );
  }

  // Restore deleted tracked files only while they are still the worktree's only changes, and exactly those files
  if (restore.length > 0) {
    const changes = readLocalChanges(worktreePath);
    const same = changes.kind === "deleted-only"
      && changes.paths.length === restore.length
      && changes.paths.every(path => restore.includes(path));
    if (!same) {
      throw new Error("its uncommitted changes changed since it was checked");
    }
    restoreDeletedFiles(worktreePath, restore);
  }

  const { stderr, exitCode } = execaSync("git", ["worktree", "remove", worktreePath], {
    cwd,
    timeout: 120000,
    reject: false,
  });

  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `git worktree remove exited with ${exitCode}`);
  }
}

/**
 * Clears the entries of worktrees whose folder is gone (`git worktree prune`). Locked entries are kept by git.
 */
export function pruneWorktrees(cwd: string): void {
  const { stderr, exitCode } = execaSync("git", ["worktree", "prune"], {
    cwd,
    timeout: 30000,
    reject: false,
  });

  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `git worktree prune exited with ${exitCode}`);
  }
}
