import { describe, expect, it } from "vitest";
import type { CommandModule } from "yargs";
import yargs from "yargs";
import { pruneAllCommand } from "./PruneAll.js";
import { pruneLocalBranchesCommand } from "./PruneLocalBranches.js";
import { prunePullRequestsCommand } from "./PrunePullRequests.js";
import { pruneWorktreesCommand } from "./PruneWorktrees.js";

// The flags and the owner/repo argument must parse in any order, and a flag must never be taken for the repository
// (or the repository for a flag): a real run read as a dry run, or the reverse, changes what gets deleted.
const commands: Array<[string, CommandModule]> = [
  ["remote", prunePullRequestsCommand],
  ["local", pruneLocalBranchesCommand],
  ["worktrees", pruneWorktreesCommand],
  ["all", pruneAllCommand],
];

const parse = (...argv: string[]) => {
  const [name] = argv;
  const command = commands.find(([commandName]) => commandName === name)![1];
  return yargs(argv)
    .command({ ...command, handler: () => {} })
    .argv as Record<string, unknown>;
};

const repo = { owner: "octo-org", repo: "octo-repo" };

describe.each(commands)("%s command arguments", name => {
  it("reads owner/repo with no flags, as a real run", () => {
    const args = parse(name, "octo-org/octo-repo");
    expect(args.repo).toEqual(repo);
    expect(args.dryRun).toBeFalsy();
    expect(args.force).toBeFalsy();
  });

  it("reads owner/repo after --dry-run", () => {
    const args = parse(name, "--dry-run", "octo-org/octo-repo");
    expect(args.repo).toEqual(repo);
    expect(args.dryRun).toBe(true);
    expect(args.force).toBeFalsy();
  });

  it("reads owner/repo before --force", () => {
    const args = parse(name, "octo-org/octo-repo", "--force");
    expect(args.repo).toEqual(repo);
    expect(args.force).toBe(true);
    expect(args.dryRun).toBeFalsy();
  });

  it("reads both flags around owner/repo", () => {
    const args = parse(name, "--dry-run", "octo-org/octo-repo", "--force");
    expect(args.repo).toEqual(repo);
    expect(args.dryRun).toBe(true);
    expect(args.force).toBe(true);
  });

  it("leaves the repository unset when only flags are given", () => {
    const args = parse(name, "--dry-run", "--force");
    expect(args.repo).toBeUndefined();
    expect(args.dryRun).toBe(true);
    expect(args.force).toBe(true);
  });

  it("leaves everything unset with no arguments", () => {
    const args = parse(name);
    expect(args.repo).toBeUndefined();
    expect(args.dryRun).toBeFalsy();
    expect(args.force).toBeFalsy();
  });
});
