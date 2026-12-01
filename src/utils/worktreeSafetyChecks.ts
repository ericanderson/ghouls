import { sep } from "node:path";
import type { PullRequest } from "../OctokitPlus.js";
import { isPullRequestMerged } from "./branchSafetyChecks.js";
import type { ProcessInfo, WorktreeEntry } from "./worktreeOperations.js";

/** A worktree counts as idle when nothing in it changed for this long */
export const IDLE_HOURS = 96;

/**
 * The facts the checks need, looked up one at a time and only when an earlier check passed.
 * Real runs ask git, the file system and lsof; tests pass fakes.
 */
export interface WorktreeFacts {
  /** HEAD is on the default branch's first-parent line, so the worktree has no commits of its own */
  isOnFirstParentLine(sha: string): boolean;
  /** HEAD is an ancestor of (or equal to) the default branch on origin */
  isAncestorOfDefaultBranch(sha: string): boolean;
  /** The most recently created pull request for the branch, merged or not */
  newestPullRequest(branch: string): PullRequest | undefined;
  /** What `git status --porcelain` shows: nothing, only tracked files deleted from the working tree, or anything else */
  readLocalChanges(worktreePath: string): LocalChanges;
  /** Processes whose working directory is inside the worktree */
  processesUsing(worktreeRealPath: string): ProcessInfo[];
  /**
   * Commits that only this worktree's HEAD history (its reflog) reaches: no branch, tag, remote-tracking ref or other
   * worktree's HEAD does. Asked only for a detached HEAD, where commits made and then left behind live nowhere else.
   */
  hasCommitsOnlyInHeadHistory(worktreePath: string): boolean;
  /**
   * The first thing in the worktree's folder that stops removal: a file modified after `sinceMs`, or another git
   * repository or submodule inside it. Paths are relative to the worktree. Undefined when there is neither.
   */
  scanTree(worktreePath: string, sinceMs: number): TreeFinding | undefined;
}

export type TreeFinding = { kind: "changed"; path: string } | { kind: "repository"; path: string };

/**
 * A worktree's uncommitted state. `deleted-only` means every change is a tracked file deleted from the working tree
 * and not staged (` D`), with nothing untracked: restoring those files from HEAD loses nothing.
 */
export type LocalChanges =
  | { kind: "clean" }
  | { kind: "deleted-only"; paths: string[] }
  /** `reason` says why deletions alone still can't be restored safely */
  | { kind: "dirty"; reason?: string };

export interface WorktreeCheckOptions {
  /** The current time in milliseconds */
  now: number;
  /** The real path of the directory ghouls runs in */
  currentDirectory: string;
  /** The real paths of every worktree git lists, the main one included */
  worktreeRealPaths: readonly string[];
}

export type WorktreeVerdict =
  /** `restore`: tracked files deleted from the working tree, restored from HEAD so plain `git worktree remove` works */
  | { action: "remove"; pr?: PullRequest; restore?: string[] }
  | { action: "prune" }
  | { action: "keep"; reason: string; pr?: PullRequest };

/**
 * Whether `path` is `dir` or inside it. Both must be real paths.
 */
export function isInsideDirectory(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Decides what to do with one worktree. The checks run in order and the first one that fails decides the reason it is
 * kept; later checks don't run, so the slow ones (the idle scan) come last.
 */
export function evaluateWorktree(
  entry: WorktreeEntry,
  facts: WorktreeFacts,
  options: WorktreeCheckOptions,
): WorktreeVerdict {
  if (entry.isMain) {
    return { action: "keep", reason: "main worktree" };
  }
  if (entry.bare) {
    return { action: "keep", reason: "bare repository" };
  }
  if (entry.locked) {
    return { action: "keep", reason: entry.lockedReason ? `locked: ${entry.lockedReason}` : "locked" };
  }
  if (entry.prunable) {
    return { action: "prune" };
  }
  if (isInsideDirectory(options.currentDirectory, entry.realPath)) {
    return { action: "keep", reason: "current directory" };
  }
  // `git worktree remove` deletes ignored files too, so a worktree nested in an ignored folder of this one (such as
  // .claude/worktrees/) would be deleted with it, whatever state it is in
  const nested = options.worktreeRealPaths.find(path =>
    path !== entry.realPath && isInsideDirectory(path, entry.realPath)
  );
  if (nested) {
    return { action: "keep", reason: `contains worktree ${nested}` };
  }

  const head = entry.head;
  if (!head) {
    return { action: "keep", reason: "no HEAD commit" };
  }

  let pr: PullRequest | undefined;
  const keep = (reason: string): WorktreeVerdict => ({ action: "keep", reason, pr });

  try {
    pr = entry.branch ? facts.newestPullRequest(entry.branch) : undefined;
  } catch (error) {
    return keep(`could not look up its pull request: ${errorMessage(error)}`);
  }

  // A worktree whose HEAD the default branch itself moved through looks merged, but it may be one an agent just
  // created and has not committed to yet
  try {
    if (facts.isOnFirstParentLine(head)) {
      return keep("no commits of its own");
    }
  } catch (error) {
    return keep(`could not check for commits of its own: ${errorMessage(error)}`);
  }

  try {
    const mergedIntoDefault = facts.isAncestorOfDefaultBranch(head);
    // A squash or rebase merge leaves the branch's commits off the default branch; the pull request's head must
    // still be exactly what is checked out, so commits made after the merge are never removed
    const mergedByPullRequest = pr !== undefined && isPullRequestMerged(pr) && pr.head.sha === head;

    if (!mergedIntoDefault && !mergedByPullRequest) {
      if (!pr) {
        return keep("not merged");
      }
      if (isPullRequestMerged(pr)) {
        return keep("commits added after the PR merged");
      }
      return keep(pr.state === "open" ? "not merged, PR is open" : "not merged, PR closed without merging");
    }
  } catch (error) {
    return keep(`could not check whether it is merged: ${errorMessage(error)}`);
  }

  // Commits made on a detached HEAD and then left behind are reachable only from this worktree's reflog, which
  // `git worktree remove` deletes
  if (entry.detached) {
    try {
      if (facts.hasCommitsOnlyInHeadHistory(entry.path)) {
        return keep("commits only in its HEAD history (detached HEAD)");
      }
    } catch (error) {
      return keep(`could not check its HEAD history: ${errorMessage(error)}`);
    }
  }

  // Deleted tracked files are still in HEAD, so they are the one change worth restoring and removing anyway; git
  // itself refuses to remove a worktree with them
  let restore: string[] | undefined;
  try {
    const changes = facts.readLocalChanges(entry.path);
    if (changes.kind === "dirty") {
      return keep(changes.reason ?? "uncommitted changes");
    }
    if (changes.kind === "deleted-only") {
      restore = changes.paths;
    }
  } catch (error) {
    return keep(`could not read git status: ${errorMessage(error)}`);
  }

  try {
    const [user] = facts.processesUsing(entry.realPath);
    if (user) {
      return keep(`in use by ${user.command || "a process"} (pid ${user.pid})`);
    }
  } catch (error) {
    return keep(`could not check for processes using it: ${errorMessage(error)}`);
  }

  try {
    const finding = facts.scanTree(entry.path, options.now - IDLE_HOURS * 60 * 60 * 1000);
    if (finding?.kind === "changed") {
      return keep(`changed in the last ${IDLE_HOURS}h (${finding.path})`);
    }
    if (finding?.kind === "repository") {
      return keep(`contains a git repository (${finding.path})`);
    }
  } catch (error) {
    return keep(`could not check for recent changes: ${errorMessage(error)}`);
  }

  return restore ? { action: "remove", pr, restore } : { action: "remove", pr };
}
