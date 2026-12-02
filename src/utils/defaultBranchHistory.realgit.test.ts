import { execaSync } from "execa";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deleteMergedBranch } from "../commands/PruneLocalBranches.js";
import { getEffectiveConfig } from "../config/getEffectiveConfig.js";
import { filterSafeBranches } from "./branchSafetyChecks.js";
import {
  type DefaultBranchHistory,
  getLocalBranches,
  isAncestorCommit,
  readDefaultBranchHistory,
} from "./localGitOperations.js";

// Real git in throwaway repositories: a bare "origin", an "upstream" clone where merges land, and the user's clone.
// No pull requests at all, so every branch found safe here is safe because origin/main holds it.

let originalCwd: string;
let root: string;
let origin: string;
let upstream: string;
let clone: string;

const git = (cwd: string, ...args: string[]) =>
  execaSync(
    "git",
    ["-c", "user.name=ghouls-test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd },
  ).stdout.trim();

const commitFile = (cwd: string, name: string) => {
  writeFileSync(join(cwd, name), `${name}\n`);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", `add ${name}`);
  return git(cwd, "rev-parse", "HEAD");
};

/** A branch in the user's clone with one commit, pushed and then merged on "GitHub" */
const branchMergedUpstream = (name: string, how: "merge" | "squash") => {
  git(clone, "switch", "-q", "-c", name, "main");
  const head = commitFile(clone, `${name}.txt`);
  git(clone, "push", "-q", "origin", name);
  git(clone, "switch", "-q", "main");
  git(upstream, "pull", "-q", "--ff-only", "origin", "main");
  git(upstream, "fetch", "-q", "origin", name);
  if (how === "merge") {
    git(upstream, "merge", "-q", "--no-ff", "-m", `Merge ${name}`, "FETCH_HEAD");
  } else {
    git(upstream, "merge", "-q", "--squash", "FETCH_HEAD");
    git(upstream, "commit", "-q", "-m", `${name} (squashed)`);
  }
  git(upstream, "push", "-q", "origin", "main");
  return head;
};

const verdicts = (history: DefaultBranchHistory) =>
  Object.fromEntries(
    filterSafeBranches(getLocalBranches(), "main", new Map(), getEffectiveConfig(), history).map(
      ({ branch, safetyCheck }) => [branch.name, safetyCheck],
    ),
  );

const read = () => {
  const result = readDefaultBranchHistory("main");
  if ("error" in result) {
    throw new Error(result.error);
  }
  return result;
};

describe("branches origin's default branch already holds, with real git", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    root = realpathSync(mkdtempSync(join(tmpdir(), "ghouls-history-")));
    origin = join(root, "origin.git");
    upstream = join(root, "upstream");
    clone = join(root, "clone");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "clone", "-q", origin, upstream);
    commitFile(upstream, "base.txt");
    git(upstream, "push", "-q", "origin", "main");
    git(root, "clone", "-q", origin, clone);
    process.chdir(clone);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(root, { recursive: true, force: true });
  });

  it("finds a merge it only learns about by fetching, and keeps fresh, unmerged and squash-merged branches", () => {
    branchMergedUpstream("merged", "merge");
    branchMergedUpstream("squashed", "squash");
    git(clone, "branch", "fresh", "main");
    git(clone, "switch", "-q", "-c", "unmerged", "main");
    commitFile(clone, "wip.txt");
    git(clone, "switch", "-q", "main");

    const result = verdicts(read());

    expect(result.merged).toEqual({ safe: true, mergedInto: "origin/main" });
    expect(result.fresh).toEqual({
      safe: false,
      reason: "no commits of its own, created or moved in the last 7 days",
    });
    expect(result.unmerged).toEqual({ safe: false, reason: "no merged PR, commits not in origin/main" });
    // A squash merge leaves the branch's own commit off main: only the pull-request rule can clear it
    expect(result.squashed).toEqual({ safe: false, reason: "no merged PR, commits not in origin/main" });
  });

  it("deletes a branch with no commits of its own once its reflog shows no move for 7 days", () => {
    // The reflog entry takes the committer date, so this branch was "created" 30 days ago
    execaSync("git", ["branch", "leftover", "main"], {
      cwd: clone,
      env: { GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60} +0000` },
    });
    git(clone, "branch", "recent", "main");

    const result = verdicts(read());

    expect(result.leftover).toEqual({ safe: true, mergedInto: "origin/main" });
    expect(result.recent.safe).toBe(false);
  });

  it("with reflogs off, judges a branch with no commits of its own by its tip commit's date", () => {
    // origin/main gets a month-old commit, then today's
    const monthAgo = `${Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60} +0000`;
    writeFileSync(join(upstream, "old.txt"), "old\n");
    git(upstream, "add", "old.txt");
    execaSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "old"], {
      cwd: upstream,
      env: { GIT_COMMITTER_DATE: monthAgo, GIT_AUTHOR_DATE: monthAgo },
    });
    commitFile(upstream, "new.txt");
    git(upstream, "push", "-q", "origin", "main");
    git(clone, "fetch", "-q", "origin");
    git(clone, "-c", "core.logAllRefUpdates=false", "branch", "old-tip", "origin/main~1");
    git(clone, "-c", "core.logAllRefUpdates=false", "branch", "recent-tip", "origin/main");

    const result = verdicts(read());

    expect(result["old-tip"]).toEqual({ safe: true, mergedInto: "origin/main" });
    expect(result["recent-tip"]).toEqual({
      safe: false,
      reason: "no commits of its own, no reflog, and its tip commit is from the last 7 days",
    });
  });

  it("keeps an idle branch whose reflog is the last way back to a discarded commit", () => {
    const monthAgo = `${Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60} +0000`;
    const env = { GIT_COMMITTER_DATE: monthAgo, GIT_AUTHOR_DATE: monthAgo };
    execaSync("git", ["switch", "-q", "-c", "reset-later", "main"], { cwd: clone, env });
    writeFileSync(join(clone, "discarded.txt"), "work\n");
    git(clone, "add", "discarded.txt");
    execaSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "work"], {
      cwd: clone,
      env,
    });
    execaSync("git", ["switch", "-q", "main"], { cwd: clone, env });
    // Thrown away a month ago: the commit is now only in this branch's reflog (and HEAD's, which the test clears)
    execaSync("git", ["branch", "-f", "reset-later", "main"], { cwd: clone, env });
    git(clone, "reflog", "expire", "--expire=now", "HEAD");

    expect(verdicts(read())["reset-later"]).toEqual({
      safe: false,
      reason: "its reflog holds commits nothing else reaches",
    });
  });

  it("force-deletes a branch origin/main holds when HEAD does not, pinned to the checked commit", () => {
    const head = branchMergedUpstream("merged", "merge");
    // The local main has not pulled the merge, so `git branch -d` refuses: not merged into HEAD
    expect(verdicts(read()).merged.safe).toBe(true);

    expect(deleteMergedBranch("merged", head)).toBe("forced");
    expect(git(clone, "branch", "--list", "merged")).toBe("");
  });

  it("reports why it can't read the history when origin is unreachable", () => {
    git(clone, "remote", "set-url", "origin", join(root, "missing.git"));

    const result = readDefaultBranchHistory("main");

    expect(result).toHaveProperty("error");
    expect((result as { error: string }).error).toContain("git fetch origin failed");
  });

  it("reports a default branch origin does not have", () => {
    const result = readDefaultBranchHistory("trunk");

    expect(result).toHaveProperty("error");
  });

  it("deletes a branch a closed PR still holds, and keeps one that only a branch on origin holds", () => {
    // The PR for "abandoned" was closed without merging after one more commit was pushed: the local copy is behind it
    git(clone, "switch", "-q", "-c", "abandoned", "main");
    commitFile(clone, "abandoned.txt");
    git(clone, "branch", "abandoned-ahead", "abandoned");
    git(clone, "switch", "-q", "abandoned-ahead");
    const prHead = commitFile(clone, "more.txt");
    // Pushed, but no PR: only a branch on origin holds it, which anyone can delete
    git(clone, "switch", "-q", "-c", "pushed-only", "main");
    commitFile(clone, "pushed.txt");
    git(clone, "push", "-q", "origin", "pushed-only");
    git(clone, "switch", "-q", "main");

    const backups = {
      byHead: new Map([[prHead, 124]]),
      byBranch: new Map([["abandoned", { number: 124, sha: prHead }]]),
      openPullRequests: new Map<string, number>(),
      isAncestor: isAncestorCommit,
    };
    const result = Object.fromEntries(
      filterSafeBranches(getLocalBranches(), "main", new Map(), getEffectiveConfig(), read(), backups).map(
        ({ branch, safetyCheck }) => [branch.name, safetyCheck],
      ),
    );

    expect(result.abandoned).toEqual({ safe: true, keptIn: "closed PR #124" });
    expect(result["abandoned-ahead"]).toEqual({ safe: true, keptIn: "closed PR #124" });
    expect(result["pushed-only"]).toEqual({ safe: false, reason: "no merged PR, commits not in origin/main" });
  });
});
