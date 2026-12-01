import { execaSync } from "execa";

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
      `Failed to delete branch ${branchName}: it now points at ${currentSha.slice(0, 7)}, not the merged PR head ${
        expectedSha.slice(0, 7)
      }`,
    );
  }

  deleteLocalBranch(branchName, true);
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
