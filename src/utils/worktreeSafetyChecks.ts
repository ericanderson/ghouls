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
  /** `git status --porcelain` is not empty */
  hasLocalChanges(worktreePath: string): boolean;
  /** Processes whose working directory is inside the worktree */
  processesUsing(worktreeRealPath: string): ProcessInfo[];
  /** A file modified after `sinceMs` (relative to the worktree), or undefined if there is none */
  findChangeSince(worktreePath: string, sinceMs: number): string | undefined;
}

export interface WorktreeCheckOptions {
  /** The current time in milliseconds */
  now: number;
  /** The real path of the directory ghouls runs in */
  currentDirectory: string;
}

export type WorktreeVerdict =
  | { action: "remove"; pr?: PullRequest }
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

  try {
    if (facts.hasLocalChanges(entry.path)) {
      return keep("uncommitted changes");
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
    const changed = facts.findChangeSince(entry.path, options.now - IDLE_HOURS * 60 * 60 * 1000);
    if (changed !== undefined) {
      return keep(`changed in the last ${IDLE_HOURS}h (${changed})`);
    }
  } catch (error) {
    return keep(`could not check for recent changes: ${errorMessage(error)}`);
  }

  return { action: "remove", pr };
}
