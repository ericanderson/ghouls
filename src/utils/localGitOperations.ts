import { execaSync } from "execa";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export interface LocalBranch {
  name: string;
  sha: string;
  isCurrent: boolean;
  lastCommitDate?: string;
  /** The worktree that has this branch checked out, if any (the current one included) */
  worktreePath?: string;
}

export interface BranchStatus {
  ahead: number;
  behind: number;
}

/**
 * Gets all local branches with their SHA and current status
 */
export function getLocalBranches(): LocalBranch[] {
  try {
    // Get all local branches with their SHAs, current branch indicator, commit date, and the worktree that has
    // each one checked out. The worktree path goes last because it may itself contain "|".
    const { stdout } = execaSync("git", [
      "branch",
      "-v",
      "--format=%(refname:short)|%(objectname)|%(HEAD)|%(committerdate:iso)|%(worktreepath)",
    ], {
      timeout: 10000,
      reject: false,
    });

    if (!stdout) {
      return [];
    }

    return stdout
      .split("\n")
      .filter(line => line.trim())
      .map(line => {
        const parts = line.split("|");
        if (parts.length < 5) {
          throw new Error(`Unexpected git branch output format: ${line}`);
        }

        const worktreePath = parts.slice(4).join("|");
        return {
          name: parts[0].trim(),
          sha: parts[1].trim(),
          isCurrent: parts[2].trim() === "*",
          lastCommitDate: parts[3].trim(),
          ...(worktreePath ? { worktreePath } : {}),
        };
      });
  } catch (error) {
    throw new Error(`Failed to get local branches: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Gets the current branch name
 */
export function getCurrentBranch(): string {
  try {
    const { stdout } = execaSync("git", ["branch", "--show-current"], {
      timeout: 5000,
      reject: false,
    });

    return stdout.trim();
  } catch (error) {
    throw new Error(`Failed to get current branch: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Checks if a branch has unpushed commits compared to its upstream
 */
export function getBranchStatus(branchName: string): BranchStatus | null {
  try {
    // First check if the branch has an upstream
    const { stdout: upstreamResult, exitCode } = execaSync(
      "git",
      ["rev-parse", "--abbrev-ref", `${branchName}@{upstream}`],
      {
        timeout: 5000,
        reject: false,
      },
    );

    // No upstream configured, or its remote branch is gone (e.g. auto-deleted after merge).
    // When the upstream is gone, git exits 128 but still echoes "<branch>@{upstream}" on stdout,
    // so check the exit code, not just the output. There is nothing to compare against; callers rely on the
    // branch matching a merged PR's head instead.
    if (exitCode !== 0 || !upstreamResult) {
      return { ahead: 0, behind: 0 };
    }

    const upstream = upstreamResult.trim();

    // Get ahead/behind status
    const { stdout } = execaSync("git", ["rev-list", "--count", "--left-right", `${upstream}...${branchName}`], {
      timeout: 5000,
      reject: false,
    });

    const parts = stdout.trim().split("\t");
    if (parts.length !== 2) {
      return null;
    }

    return {
      behind: parseInt(parts[0], 10) || 0,
      ahead: parseInt(parts[1], 10) || 0,
    };
  } catch (error) {
    // If we can't determine status, assume it's not safe to delete
    return null;
  }
}

/**
 * Deletes a local branch
 */
export function deleteLocalBranch(branchName: string, force: boolean = false): void {
  try {
    const args = ["branch", force ? "-D" : "-d", branchName];
    execaSync("git", args, {
      timeout: 10000,
    });
  } catch (error) {
    throw new Error(`Failed to delete branch ${branchName}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Force-deletes a branch (`git branch -D`), but only while it still points at `expectedSha`.
 *
 * For squash- and rebase-merged pull requests, `git branch -d` refuses ("not fully merged") once the
 * remote branch is gone, because the branch's own commits never land on the base branch. The caller
 * must already have verified that `expectedSha` is the head of a merged pull request; re-reading the
 * branch here makes sure nothing was committed to it in the meantime. `git branch -D` still refuses a
 * branch that is checked out in any worktree.
 */
export function forceDeleteBranchAtSha(branchName: string, expectedSha: string): void {
  const { stdout, exitCode } = execaSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`], {
    timeout: 5000,
    reject: false,
  });
  const currentSha = stdout.trim();

  if (exitCode !== 0 || !currentSha) {
    throw new Error(`Failed to delete branch ${branchName}: it no longer exists`);
  }

  if (currentSha !== expectedSha) {
    throw new Error(
      `Failed to delete branch ${branchName}: it now points at ${currentSha.slice(0, 7)}, not the checked commit ${
        expectedSha.slice(0, 7)
      }`,
    );
  }

  deleteLocalBranch(branchName, true);
}

/**
 * What the default branch on origin already holds, read after a fetch, with a fixed number of git calls however many
 * branches there are.
 */
export interface DefaultBranchHistory {
  /** The default branch on origin, e.g. "origin/main" */
  ref: string;
  /** Commits of local branch tips that are ancestors of (or equal to) the default branch on origin */
  containedTips: Set<string>;
  /** The commits on the default branch's first-parent line: the ones it moved through itself */
  firstParentLine: Set<string>;
  /**
   * What a local branch's reflog says: when it was last created or moved, and whether it holds commits nothing else
   * reaches. Without this function, branches with no commits of their own are always kept.
   */
  reflog?: (branchName: string) => BranchReflog;
  /** The current time in milliseconds, to compare with the reflog */
  now?: number;
}

/**
 * - `moved`: the newest reflog entry's time in milliseconds, and whether the reflog reaches commits that no ref does;
 * - `expired`: the reflog file exists but its entries were expired;
 * - `absent`: no reflog file (reflogs off, or a branch created where they were off), so the tip commit's date has to
 *   stand in for the branch's age;
 * - `unknown`: git failed. Says nothing about the branch's age, so the branch is kept.
 */
export type BranchReflog =
  | { kind: "moved"; at: number; holdsUnreachable: boolean }
  | { kind: "expired" }
  | { kind: "absent" }
  | { kind: "unknown" };

/**
 * Reads a local branch's reflog. Any failure is `unknown`, never a guess that the branch is old.
 */
export function readBranchReflog(branchName: string): BranchReflog {
  const run = (args: string[], options: { input?: string } = {}) =>
    execaSync("git", args, { timeout: 30000, reject: false, ...options });

  // A reflog file that exists but has no entries was expired (git leaves the empty file); no file at all means
  // reflogs are off, or were when the branch was made
  const gitPath = run(["rev-parse", "--git-path", `logs/refs/heads/${branchName}`]);
  if (gitPath.exitCode !== 0 || !gitPath.stdout.trim()) {
    return { kind: "unknown" };
  }
  if (!existsSync(resolve(process.cwd(), gitPath.stdout.trim()))) {
    return { kind: "absent" };
  }

  const reflog = run(["log", "--walk-reflogs", "--date=unix", "--format=%H %gd", `refs/heads/${branchName}`, "--"]);
  if (reflog.exitCode !== 0) {
    return { kind: "unknown" };
  }
  const entries = reflog.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  if (entries.length === 0) {
    return { kind: "expired" };
  }

  const seconds = /@\{(\d+)\}$/.exec(entries[0])?.[1];
  if (!seconds) {
    return { kind: "unknown" };
  }

  // Commits the reflog reaches that nothing else does (e.g. left behind by `git branch -f`): deleting the branch
  // deletes its reflog, the last way back to them
  const commits = [...new Set(entries.map(entry => entry.split(" ")[0]))];
  const unreachable = run(["rev-list", "--max-count=1", "--stdin"], {
    input: [...commits, "--not", "--all", ""].join("\n"),
  });
  if (unreachable.exitCode !== 0) {
    return { kind: "unknown" };
  }

  return { kind: "moved", at: Number(seconds) * 1000, holdsUnreachable: unreachable.stdout.trim() !== "" };
}

/**
 * Fetches origin, then reads which local branch tips the default branch on origin contains. Returns the reason
 * instead when it can't (no `origin`, offline, no such branch), so the caller can fall back to pull requests alone.
 */
export function readDefaultBranchHistory(defaultBranch: string): DefaultBranchHistory | { error: string } {
  const run = (args: string[], timeout: number) => execaSync("git", args, { timeout, reject: false });
  const firstLine = (text: string) => text.trim().split("\n")[0];

  // Check against the default branch as it is now, not as of the last fetch. Only remote-tracking refs change.
  const fetch = run(["fetch", "--quiet", "origin"], 120000);
  if (fetch.failed || fetch.exitCode !== 0) {
    return { error: `git fetch origin failed: ${firstLine(fetch.stderr) || `git exited with ${fetch.exitCode}`}` };
  }

  const ref = `refs/remotes/origin/${defaultBranch}`;
  const tips = run(["for-each-ref", `--merged=${ref}`, "--format=%(objectname)", "refs/heads"], 30000);
  if (tips.exitCode !== 0) {
    return { error: `could not read branches merged into origin/${defaultBranch}: ${firstLine(tips.stderr)}` };
  }

  const firstParent = run(["rev-list", "--first-parent", ref], 60000);
  if (firstParent.exitCode !== 0) {
    return { error: `could not read the history of origin/${defaultBranch}: ${firstLine(firstParent.stderr)}` };
  }

  const lines = (text: string) => new Set(text.split("\n").map(line => line.trim()).filter(Boolean));
  return {
    ref: `origin/${defaultBranch}`,
    containedTips: lines(tips.stdout),
    firstParentLine: lines(firstParent.stdout),
    reflog: readBranchReflog,
    now: Date.now(),
  };
}

/**
 * Whether `sha` is an ancestor of, or the same as, `other`. False when git can't tell (a commit it doesn't have).
 */
export function isAncestorCommit(sha: string, other: string): boolean {
  const { exitCode } = execaSync("git", ["merge-base", "--is-ancestor", sha, other], { timeout: 10000, reject: false });
  return exitCode === 0;
}

/**
 * Returns the top-level directory of the current working tree, or null when not inside a git repository.
 * Asks git rather than looking for a `.git` directory, which is a file in linked worktrees and submodules.
 * Throws if git fails for any other reason, so a repository's configuration is never silently skipped.
 */
export function getRepositoryRoot(): string | null {
  const { stdout, stderr, exitCode } = execaSync("git", ["rev-parse", "--show-toplevel"], {
    timeout: 5000,
    reject: false,
  });

  if (exitCode === 0 && stdout.trim()) {
    return stdout.trim();
  }

  if (stderr.includes("not a git repository")) {
    return null;
  }

  throw new Error(`Failed to determine the git repository root: ${stderr.trim() || `git exited with ${exitCode}`}`);
}

/**
 * Checks if we're in a git repository
 */
export function isGitRepository(): boolean {
  try {
    execaSync("git", ["rev-parse", "--git-dir"], {
      timeout: 5000,
      reject: false,
    });
    return true;
  } catch {
    return false;
  }
}
