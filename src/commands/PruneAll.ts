import type { CommandModule } from "yargs";
import { createOctokitPlus } from "../utils/createOctokitPlus.js";
import { getGitRemote } from "../utils/getGitRemote.js";
import { isGitRepository } from "../utils/localGitOperations.js";
import { output, outputError, outputSection, outputWarning, setOutputOptions } from "../utils/outputFormatter.js";
import { PromptCancelledError } from "../utils/promptWithCancel.js";

export const pruneAllCommand: CommandModule = {
  handler: async (args: any) => {
    setOutputOptions({ verbose: Boolean(args.verbose) });

    let owner: string;
    let repo: string;

    // Ensure we're in a git repository if no repo is specified
    if (!args.repo && !isGitRepository()) {
      throw new Error("This command must be run from within a git repository or specify owner/repo.");
    }

    if (args.repo) {
      // Use provided repo
      owner = args.repo.owner;
      repo = args.repo.repo;
    } else {
      // Try to get from git remote
      const gitRemote = getGitRemote();
      if (!gitRemote) {
        throw new Error(
          "No repo specified and unable to detect from git remote. Please run from a git repository or specify owner/repo.",
        );
      }
      owner = gitRemote.owner;
      repo = gitRemote.repo;
    }

    // Note: octokitPlus is created here to ensure authentication is available,
    // but the actual API calls are made within the individual command handlers
    createOctokitPlus();

    output("👻 Starting combined branch cleanup...");

    let remoteSuccess = false;
    let worktreesSuccess = false;
    let localSuccess = false;
    let remoteError: Error | undefined;
    let worktreesError: Error | undefined;
    let localError: Error | undefined;

    // Phase 1: Remote branch pruning
    outputSection("Phase 1: Remote Branch Cleanup");
    try {
      // Import dynamically to avoid circular dependencies
      const { prunePullRequestsCommand } = await import("./PrunePullRequests.js");
      await prunePullRequestsCommand.handler!({
        ...args,
        repo: { owner, repo },
      });
      remoteSuccess = true;
    } catch (error) {
      if (error instanceof PromptCancelledError) {
        // The user backed out: stop here rather than going on to delete local branches
        throw error;
      }
      remoteError = error instanceof Error ? error : new Error(String(error));
      outputError(`❌ Remote cleanup failed: ${remoteError.message}`);
    }

    // Phase 2: Worktree removal, before local pruning: git refuses to delete a branch checked out in a worktree,
    // so removing merged worktrees first frees their branches for phase 3 (continue even if remote failed)
    outputSection("Phase 2: Worktree Cleanup");
    try {
      // Import dynamically to avoid circular dependencies
      const { pruneWorktreesCommand } = await import("./PruneWorktrees.js");
      await pruneWorktreesCommand.handler!({
        ...args,
        repo: { owner, repo },
      });
      worktreesSuccess = true;
    } catch (error) {
      if (error instanceof PromptCancelledError) {
        // The user backed out: stop here rather than going on to delete local branches
        throw error;
      }
      worktreesError = error instanceof Error ? error : new Error(String(error));
      outputError(`❌ Worktree cleanup failed: ${worktreesError.message}`);
    }

    // Phase 3: Local branch pruning (continue even if an earlier phase failed)
    outputSection("Phase 3: Local Branch Cleanup");
    try {
      // Import dynamically to avoid circular dependencies
      const { pruneLocalBranchesCommand } = await import("./PruneLocalBranches.js");
      await pruneLocalBranchesCommand.handler!({
        ...args,
        repo: { owner, repo },
      });
      localSuccess = true;
    } catch (error) {
      if (error instanceof PromptCancelledError) {
        throw error;
      }
      localError = error instanceof Error ? error : new Error(String(error));
      outputError(`❌ Local cleanup failed: ${localError.message}`);
    }

    // Final summary
    outputSection("Combined Cleanup Summary");
    output(`Remote cleanup: ${remoteSuccess ? "✅ Success" : "❌ Failed"}`);
    output(`Worktree cleanup: ${worktreesSuccess ? "✅ Success" : "❌ Failed"}`);
    output(`Local cleanup: ${localSuccess ? "✅ Success" : "❌ Failed"}`);

    // Exit with error code if every operation failed
    if (!remoteSuccess && !worktreesSuccess && !localSuccess) {
      outputError("❌ All cleanup operations failed!");
      process.exit(1);
    } else if (!remoteSuccess || !worktreesSuccess || !localSuccess) {
      // Partial success
      outputWarning("Cleanup completed with some errors.");
      process.exit(0);
    } else {
      output("👻 All cleanup operations completed successfully!");
    }
  },
  command: "all [--dry-run] [--force] [repo]",
  describe: "Clean up merged remote branches, worktrees and local branches",
  builder: yargs =>
    yargs
      .env("GHOULS")
      .option("dry-run", {
        type: "boolean",
        description: "Perform a dry run (show what would be deleted)",
      })
      .option("force", {
        type: "boolean",
        description: "Skip interactive mode and delete all safe branches automatically",
      })
      .option("verbose", {
        alias: "v",
        type: "boolean",
        description: "Show detailed output including progress information",
        default: false,
      })
      .positional("repo", {
        type: "string",
        coerce: (s: string | undefined) => {
          if (!s) {
            return undefined;
          }

          // Validate repo string format (owner/repo)
          const parts = s.split("/");
          if (parts.length !== 2 || !parts[0] || !parts[1]) {
            throw new Error("Repository must be in the format 'owner/repo'");
          }

          // Validate owner and repo names (GitHub naming rules)
          const ownerRegex = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/;
          const repoRegex = /^[a-zA-Z0-9._-]+$/;

          if (!ownerRegex.test(parts[0])) {
            throw new Error(
              "Invalid owner name. Must contain only alphanumeric characters and hyphens, and cannot start or end with a hyphen.",
            );
          }

          if (!repoRegex.test(parts[1])) {
            throw new Error(
              "Invalid repository name. Must contain only alphanumeric characters, dots, underscores, and hyphens.",
            );
          }

          return { owner: parts[0], repo: parts[1] };
        },
      }),
};
