import ProgressBar from "progress";
import type { CommandModule } from "yargs";
import { type EffectiveConfig, getEffectiveConfig } from "../config/getEffectiveConfig.js";
import { OctokitPlus, PullRequest } from "../OctokitPlus.js";
import { getProtectedBranchReason, isPullRequestMerged } from "../utils/branchSafetyChecks.js";
import { loadConfig } from "../utils/configLoader.js";
import { createOctokitPlus } from "../utils/createOctokitPlus.js";
import { getGitRemote } from "../utils/getGitRemote.js";
import {
  countBranches,
  isVerbose,
  output,
  outputError,
  outputSummary,
  setOutputOptions,
  verboseOutput,
} from "../utils/outputFormatter.js";
import { ownerAndRepoMatch } from "../utils/ownerAndRepoMatch.js";
import { promptWithCancel } from "../utils/promptWithCancel.js";

export const prunePullRequestsCommand: CommandModule = {
  handler: async (args: any) => {
    setOutputOptions({ verbose: Boolean(args.verbose) });

    let owner: string;
    let repo: string;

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

    const prunePullRequest = new PrunePullRequest(
      createOctokitPlus(),
      args.dryRun,
      args.force,
      owner,
      repo,
    );

    await prunePullRequest.perform();
  },
  command: "remote [--dry-run] [--force] [repo]",
  describe: "Delete merged remote branches from pull requests",
  builder: yargs =>
    yargs
      .env("GHOULS")
      .option("dry-run", {
        type: "boolean",
        description: "Perform a dry run (show what would be deleted)",
      })
      .option("force", {
        type: "boolean",
        description: "Skip interactive mode and delete all merged branches automatically",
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

interface BranchToDelete {
  ref: string;
  pr: PullRequest;
}

class PrunePullRequest {
  constructor(
    private octokitPlus: OctokitPlus,
    private dryRun: boolean,
    private force: boolean,
    private owner: string,
    private repo: string,
  ) {}

  public async perform() {
    verboseOutput("Scanning for remote branches that can be safely deleted...");

    // Load configuration first: an invalid config file stops the run before anything else happens.
    // The default branch is always protected, whatever the configuration says.
    const config = loadConfig();
    const defaultBranch = await this.octokitPlus.getDefaultBranch(this.owner, this.repo);
    const effectiveConfig = getEffectiveConfig(config, defaultBranch);

    // First collect all branches that can be deleted
    const branchesToDelete = await this.collectDeletableBranches(effectiveConfig);

    if (branchesToDelete.length === 0) {
      output("No remote branches found that can be safely deleted.");
      return;
    }

    output(`Found ${countBranches(branchesToDelete.length, "remote")} that can be safely deleted.`);

    // Get branches to delete based on mode
    let selectedBranches = branchesToDelete;

    if (!this.force && !this.dryRun) {
      // Interactive mode
      const choices = branchesToDelete.map(({ ref, pr }) => {
        const mergeDate = pr.merged_at ? new Date(pr.merged_at).toLocaleDateString() : "unknown";
        return {
          name: `${ref} (PR #${pr.number}: ${pr.title || "No title"}, merged: ${mergeDate})`,
          value: ref,
          checked: true,
        };
      });

      // Escape or Ctrl+C rejects with PromptCancelledError, which ends the command before anything is deleted
      const { selected } = await promptWithCancel<{ selected: string[] }>([
        {
          type: "checkbox",
          name: "selected",
          message: "👻 Select remote branches to delete (Escape to cancel):",
          choices,
          pageSize: 20,
        },
      ]);

      if (selected.length === 0) {
        output("No branches selected for deletion.");
        return;
      }

      selectedBranches = branchesToDelete.filter(({ ref }) => selected.includes(ref));
    }

    // Delete selected branches
    output(`\n${this.dryRun ? "Would delete" : "Deleting"} ${countBranches(selectedBranches.length, "remote")}:`);

    // The progress bar is verbose-only detail, and needs a TTY: progress's interrupt() calls
    // stream.clearLine(), which doesn't exist on a non-TTY stream.
    let bar: ProgressBar | null = null;

    if (isVerbose() && process.stderr.isTTY) {
      bar = new ProgressBar(":bar :branch (:current/:total)", {
        total: selectedBranches.length,
        width: 30,
        stream: process.stderr,
      });
    }

    // Without a bar, results go to stdout and errors to stderr; the bar writes everything to stderr
    const report = (message: string, isError = false) => {
      if (bar) {
        bar.interrupt(message);
      } else if (isError) {
        outputError(`  ${message}`);
      } else {
        output(`  ${message}`);
      }
    };

    let deletedCount = 0;
    let errorCount = 0;

    for (const { ref, pr } of selectedBranches) {
      if (bar) {
        bar.update(deletedCount + errorCount, { branch: `${ref} (#${pr.number})` });
      }

      try {
        if (this.dryRun) {
          report(`[DRY RUN] Would delete: ${ref} (PR #${pr.number})`);
        } else {
          await this.octokitPlus.deleteReference(pr.head);
          report(`💀 Deleted: ${ref} (PR #${pr.number})`);
        }
        deletedCount++;
      } catch (error) {
        report(`Error deleting ${ref}: ${error instanceof Error ? error.message : String(error)}`, true);
        errorCount++;
      }
    }

    if (bar) {
      bar.update(selectedBranches.length, { branch: "" });
      bar.terminate();
    }

    // Summary
    const summaryItems: string[] = [];
    if (this.dryRun) {
      summaryItems.push(`Would delete: ${countBranches(deletedCount, "remote")}`);
    } else {
      summaryItems.push(
        `${deletedCount > 0 ? "👻 " : ""}Successfully deleted: ${countBranches(deletedCount, "remote")}`,
      );
    }

    if (errorCount > 0) {
      summaryItems.push(`Failed to delete: ${countBranches(errorCount, "remote")} (see errors above)`);
    }

    outputSummary(summaryItems);
  }

  private async collectDeletableBranches(effectiveConfig: EffectiveConfig): Promise<BranchToDelete[]> {
    const branchesToDelete: BranchToDelete[] = [];
    let mergedCount = 0;

    const pullRequests = this.octokitPlus.getPullRequests({
      repo: this.repo,
      owner: this.owner,
      per_page: 100,
      state: "closed",
      sort: "updated",
      direction: "desc",
    });

    for await (const pr of pullRequests) {
      // merged_at, not merge_commit_sha: GitHub sets merge_commit_sha on PRs closed without merging too
      if (!isPullRequestMerged(pr) || !ownerAndRepoMatch(pr.head, pr.base)) {
        continue;
      }
      mergedCount++;

      // Never delete protected branches (default branch, main, master and configured patterns),
      // even if they were the head of a merged PR
      if (getProtectedBranchReason(pr.head.ref, effectiveConfig)) {
        continue;
      }

      const ref = await this.octokitPlus.getReference(pr.head);
      if (!ref) {
        continue;
      }

      if (ref.object.sha !== pr.head.sha) {
        // if the current branch's sha doesn't match the one from the PR, then we shouldn't delete it
        continue;
      }

      branchesToDelete.push({
        ref: `heads/${pr.head.ref}`,
        pr,
      });
    }

    verboseOutput(`Checked ${mergedCount} merged pull requests from this repository`);

    return branchesToDelete;
  }
}
