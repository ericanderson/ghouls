import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandModule } from "yargs";
import yargs from "yargs";
import { pruneAllCommand } from "./PruneAll.js";
import { pruneLocalBranchesCommand } from "./PruneLocalBranches.js";
import { prunePullRequestsCommand } from "./PrunePullRequests.js";
import { pruneWorktreesCommand } from "./PruneWorktrees.js";

// Options may come from GHOULS_-prefixed environment variables only. Without a prefix, yargs reads
// every variable, so an unrelated FORCE=true in the environment would skip the confirmation prompt.
const commands: Array<[string, CommandModule]> = [
  ["remote", prunePullRequestsCommand],
  ["local", pruneLocalBranchesCommand],
  ["worktrees", pruneWorktreesCommand],
  ["all", pruneAllCommand],
];

const parse = (name: string, command: CommandModule) =>
  yargs([name])
    .command({ ...command, handler: () => {} })
    .argv as Record<string, unknown>;

describe.each(commands)("%s command environment options", (name, command) => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ignores unprefixed FORCE and DRY_RUN", () => {
    vi.stubEnv("FORCE", "true");
    vi.stubEnv("DRY_RUN", "true");

    const args = parse(name, command);

    expect(args.force).toBeFalsy();
    expect(args.dryRun).toBeFalsy();
  });

  it("reads GHOULS_FORCE and GHOULS_DRY_RUN", () => {
    vi.stubEnv("GHOULS_FORCE", "true");
    vi.stubEnv("GHOULS_DRY_RUN", "true");

    const args = parse(name, command);

    expect(args.force).toBe(true);
    expect(args.dryRun).toBe(true);
  });
});
