import { execaSync } from "execa";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getEffectiveConfig } from "../config/getEffectiveConfig.js";
import type { PullRequest } from "../OctokitPlus.js";
import { isBranchSafeToDelete } from "../utils/branchSafetyChecks.js";
import { forceDeleteBranchAtSha, getLocalBranches } from "../utils/localGitOperations.js";
import { deleteMergedBranch } from "./PruneLocalBranches.js";

// These tests run real git in a throwaway repository under the OS temp directory, to check how
// `git branch -d` and the verified force delete behave for merge-commit and squash merges.

let originalCwd: string;
let root: string;
let repo: string;

const git = (...args: string[]) =>
  execaSync("git", ["-c", "user.name=ghouls-test", "-c", "user.email=test@example.com", ...args], {
    cwd: repo,
  }).stdout.trim();

const commitFile = (name: string, content: string, message: string) => {
  writeFileSync(join(repo, name), content);
  git("add", name);
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
};

const branchExists = (name: string) =>
  execaSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], { cwd: repo, reject: false })
    .exitCode === 0;

const mergedPR = (ref: string, sha: string) =>
  ({
    number: 7,
    head: { ref, sha, label: `owner:${ref}`, repo: null },
    merged_at: "2026-01-01T00:00:00Z",
  }) as unknown as PullRequest;

describe("deleting merged branches with real git", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    root = realpathSync(mkdtempSync(join(tmpdir(), "ghouls-realgit-")));
    repo = join(root, "repo");
    execaSync("git", ["init", "-q", "-b", "main", repo]);
    commitFile("base.txt", "base\n", "base");
    process.chdir(repo);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(root, { recursive: true, force: true });
  });

  it("uses plain git branch -d for a merge-commit merge", () => {
    git("switch", "-q", "-c", "feature");
    const featureSha = commitFile("feature.txt", "feature\n", "feat: feature");
    git("switch", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "Merge feature", "feature");

    expect(deleteMergedBranch("feature", mergedPR("feature", featureSha))).toBe("normal");
    expect(branchExists("feature")).toBe(false);
  });

  it("force-deletes a squash-merged branch that git branch -d refuses", () => {
    git("switch", "-q", "-c", "feature");
    const featureSha = commitFile("feature.txt", "feature\n", "feat: feature");
    git("switch", "-q", "main");
    git("merge", "-q", "--squash", "feature");
    git("commit", "-q", "-m", "feat: feature (#7)");

    expect(deleteMergedBranch("feature", mergedPR("feature", featureSha))).toBe("forced");
    expect(branchExists("feature")).toBe(false);
  });

  it("keeps a squash-merged branch that got a new commit after the PR merged", () => {
    git("switch", "-q", "-c", "feature");
    const mergedHead = commitFile("feature.txt", "feature\n", "feat: feature");
    git("switch", "-q", "main");
    git("merge", "-q", "--squash", "feature");
    git("commit", "-q", "-m", "feat: feature (#7)");
    git("switch", "-q", "feature");
    commitFile("more.txt", "unmerged work\n", "wip: more");
    git("switch", "-q", "main");

    expect(() => deleteMergedBranch("feature", mergedPR("feature", mergedHead))).toThrow(
      "not the merged PR head",
    );
    expect(branchExists("feature")).toBe(true);
  });

  it("never force-deletes a branch that is checked out in another worktree", () => {
    git("switch", "-q", "-c", "feature");
    const featureSha = commitFile("feature.txt", "feature\n", "feat: feature");
    git("switch", "-q", "main");
    git("merge", "-q", "--squash", "feature");
    git("commit", "-q", "-m", "feat: feature (#7)");
    git("worktree", "add", "-q", join(root, "other"), "feature");

    expect(() => forceDeleteBranchAtSha("feature", featureSha)).toThrow("Failed to delete branch feature");
    expect(branchExists("feature")).toBe(true);
  });

  it("skips a merged branch checked out in another worktree before trying to delete it", () => {
    git("switch", "-q", "-c", "feature");
    const featureSha = commitFile("feature.txt", "feature\n", "feat: feature");
    git("switch", "-q", "main");
    git("merge", "-q", "--squash", "feature");
    git("commit", "-q", "-m", "feat: feature (#7)");
    const otherWorktree = join(root, "other");
    git("worktree", "add", "-q", otherWorktree, "feature");

    const branches = getLocalBranches();
    const feature = branches.find(branch => branch.name === "feature");
    expect(feature?.worktreePath).toBe(otherWorktree);
    expect(branches.find(branch => branch.name === "main")).toMatchObject({ isCurrent: true, worktreePath: repo });

    expect(isBranchSafeToDelete(feature!, "main", mergedPR("feature", featureSha), getEffectiveConfig())).toEqual({
      safe: false,
      reason: `checked out in worktree ${otherWorktree}`,
    });
    expect(branchExists("feature")).toBe(true);
  });

  it("reports a branch that no longer exists", () => {
    expect(() => forceDeleteBranchAtSha("missing", "0".repeat(40))).toThrow("it no longer exists");
  });
});
