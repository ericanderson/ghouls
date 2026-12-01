import ProgressBar from "progress";
import type { CommandModule } from "yargs";
import { getEffectiveConfig } from "../config/getEffectiveConfig.js";
import { OctokitPlus, PullRequest } from "../OctokitPlus.js";
import {
  filterSafeBranches,
  isPullRequestMerged,
  type RemoteCopies,
  type SafetyCheckResult,
} from "../utils/branchSafetyChecks.js";
import { loadConfig } from "../utils/configLoader.js";
import { createOctokitPlus } from "../utils/createOctokitPlus.js";
import { getGitRemote } from "../utils/getGitRemote.js";
import {
  type DefaultBranchHistory,
  deleteLocalBranch,
  forceDeleteBranchAtSha,
  getCurrentBranch,
  getLocalBranches,
  isAncestorCommit,
  isGitRepository,
  readDefaultBranchHistory,
  readRemoteBranches,
} from "../utils/localGitOperations.js";
import {
  countBranches,
  isVerbose,
  output,
  outputError,
  outputSummary,
  outputWarning,
  setOutputOptions,
  verboseOutput,
} from "../utils/outputFormatter.js";
import { promptWithCancel } from "../utils/promptWithCancel.js";

/**
 * Deletes a branch that passed the safety checks at `checkedSha`.
 *
 * Tries `git branch -d` first, so git's own merge check still applies wherever it can. git refuses a branch that is
 * not merged into HEAD or its upstream: squash- and rebase-merged branches once their remote branch is gone, and
 * branches merged into origin's default branch while HEAD is elsewhere or behind. For those, fall back to a force
 * delete that only succeeds while the branch still points at the commit that was checked.
 */
export function deleteMergedBranch(branchName: string, checkedSha: string): "normal" | "forced" {
  try {
    deleteLocalBranch(branchName);
    return "normal";
  } catch {
    forceDeleteBranchAtSha(branchName, checkedSha);
    return "forced";
  }
}

/**
 * How a deleted branch is labelled: its pull request, the default branch that holds it, or the branch on origin that
 * still has it.
 */
function describeMerge(matchingPR: PullRequest | undefined, safetyCheck: SafetyCheckResult): string {
  const parts = [];
  if (matchingPR) {
    parts.push(`#${matchingPR.number}`);
  }
  if (safetyCheck.mergedInto) {
    parts.push(`merged into ${safetyCheck.mergedInto}`);
  }
  if (safetyCheck.keptOn) {
    parts.push(`kept on ${safetyCheck.keptOn}`);
  }
  return parts.length > 0 ? parts.join(", ") : "no PR";
}

export const pruneLocalBranchesCommand: CommandModule = {
  handler: async (args: any) => {
    setOutputOptions({ verbose: Boolean(args.verbose) });

    let owner: string;
    let repo: string;

    // Ensure we're in a git repository
    if (!isGitRepository()) {
      throw new Error("This command must be run from within a git repository.");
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

    const pruneLocalBranches = new PruneLocalBranches(
      createOctokitPlus(),
      args.dryRun,
      args.force,
      owner,
      repo,
    );

    await pruneLocalBranches.perform();
  },
  command: "local [repo]",
  describe: "Delete merged local branches from pull requests",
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

class PruneLocalBranches {
  constructor(
    private octokitPlus: OctokitPlus,
    private dryRun: boolean,
    private force: boolean,
    private owner: string,
    private repo: string,
  ) {}

  public async perform() {
    verboseOutput("Scanning for local branches that can be safely deleted...");

    // Load configuration first: an invalid config file stops the run before anything else happens
    const config = loadConfig();

    // Get all local branches
    const localBranches = getLocalBranches();
    const currentBranch = getCurrentBranch();

    verboseOutput(`Found ${countBranches(localBranches.length, "local")}`);

    if (localBranches.length === 0) {
      output("No local branches found.");
      return;
    }

    // Get merged PRs from GitHub
    verboseOutput("Fetching merged pull requests from GitHub...");
    const mergedPRs = await this.getMergedPRsMap();
    verboseOutput(`Found ${mergedPRs.size} merged pull requests`);

    // The default branch is always protected, whatever the configuration says
    const defaultBranch = await this.octokitPlus.getDefaultBranch(this.owner, this.repo);
    const effectiveConfig = getEffectiveConfig(config, defaultBranch);

    // Branches whose every commit is already on the default branch are safe too, PR or not. Without a fresh
    // origin/<default branch> to compare against, only the pull-request rule applies.
    verboseOutput(`Fetching origin to compare branches with origin/${defaultBranch}...`);
    const read = readDefaultBranchHistory(defaultBranch);
    let history: DefaultBranchHistory | undefined;
    if (read && "error" in read) {
      outputWarning(`${read.error}. Only branches of merged pull requests are checked.`);
    } else {
      history = read;
    }

    // A branch that a branch on origin still holds is safe too, unless it has an open pull request
    const remote = await this.readRemoteCopies();

    // Filter branches for safety
    const branchAnalysis = filterSafeBranches(
      localBranches,
      currentBranch,
      mergedPRs,
      effectiveConfig,
      history,
      remote,
    );
    const safeBranches = branchAnalysis.filter(analysis => analysis.safetyCheck.safe);
    const unsafeBranches = branchAnalysis.filter(analysis => !analysis.safetyCheck.safe);

    if (safeBranches.length === 0) {
      output("No local branches are safe to delete.");
    } else {
      output(`Found ${countBranches(safeBranches.length, "local")} that can be safely deleted.`);
    }

    // Always say why a branch is kept: a skip is a refusal, so it is never hidden behind --verbose
    if (unsafeBranches.length > 0) {
      output(`Skipping ${countBranches(unsafeBranches.length, "unsafe")}:`);
      for (const { branch, safetyCheck } of unsafeBranches) {
        output(`  - ${branch.name} (${safetyCheck.reason})`);
      }
    }

    if (safeBranches.length === 0) {
      return;
    }

    // Get branches to delete based on mode
    let branchesToDelete = safeBranches;

    if (!this.force && !this.dryRun) {
      // Interactive mode
      const choices = safeBranches.map(({ branch, matchingPR, safetyCheck }) => {
        const prInfo = matchingPR ? `PR #${matchingPR.number}` : describeMerge(undefined, safetyCheck);
        const lastCommit = branch.lastCommitDate ? new Date(branch.lastCommitDate).toLocaleDateString() : "unknown";
        return {
          name: `${branch.name} (${prInfo}, last commit: ${lastCommit})`,
          value: branch.name,
          checked: true,
        };
      });

      // Escape or Ctrl+C rejects with PromptCancelledError, which ends the command before anything is deleted
      const { selectedBranches } = await promptWithCancel<{ selectedBranches: string[] }>([
        {
          type: "checkbox",
          name: "selectedBranches",
          message: "👻 Select branches to delete (Escape to cancel):",
          choices,
          pageSize: 20,
        },
      ]);

      if (selectedBranches.length === 0) {
        output("No branches selected for deletion.");
        return;
      }

      branchesToDelete = safeBranches.filter(({ branch }) => selectedBranches.includes(branch.name));
    }

    // Show what will be deleted
    output(`\n${this.dryRun ? "Would delete" : "Deleting"} ${countBranches(branchesToDelete.length, "local")}:`);

    // The progress bar is verbose-only detail, and needs a TTY: progress's interrupt() calls
    // stream.clearLine(), which doesn't exist on a non-TTY stream.
    let bar: ProgressBar | null = null;

    if (isVerbose() && process.stderr.isTTY) {
      bar = new ProgressBar(":bar :branch (:current/:total)", {
        total: branchesToDelete.length,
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

    for (const { branch, matchingPR, safetyCheck } of branchesToDelete) {
      const prInfo = describeMerge(matchingPR, safetyCheck);

      if (bar) {
        bar.update(deletedCount + errorCount, {
          branch: `${branch.name} (${prInfo})`,
        });
      }

      try {
        if (this.dryRun) {
          report(`[DRY RUN] Would delete: ${branch.name} (${prInfo})`);
        } else {
          const how = deleteMergedBranch(branch.name, branch.sha);
          // A forced delete of a branch the default branch holds needs no label: git only refused it because HEAD
          // does not contain it
          const squashed = how === "forced" && !safetyCheck.mergedInto && !safetyCheck.keptOn;
          report(`💀 Deleted: ${branch.name} (${prInfo}${squashed ? ", squash/rebase-merged" : ""})`);
        }
        deletedCount++;
      } catch (error) {
        report(`Error deleting ${branch.name}: ${error instanceof Error ? error.message : String(error)}`, true);
        errorCount++;
      }
    }

    if (bar) {
      bar.update(branchesToDelete.length, { branch: "" });
      bar.terminate();
    }

    // Summary
    const summaryItems: string[] = [];
    if (this.dryRun) {
      summaryItems.push(`Would delete: ${countBranches(deletedCount, "local")}`);
    } else {
      summaryItems.push(
        `${deletedCount > 0 ? "👻 " : ""}Successfully deleted: ${countBranches(deletedCount, "local")}`,
      );
    }

    if (errorCount > 0) {
      summaryItems.push(`Failed to delete: ${countBranches(errorCount, "local")} (see errors above)`);
    }

    summaryItems.push(`Skipped (unsafe): ${unsafeBranches.length}`);

    outputSummary(summaryItems);
  }

  /**
   * origin's branches and the open pull requests, for the remote-copy rule. Without them that rule is skipped, with a
   * warning when origin could not be read.
   */
  private async readRemoteCopies(): Promise<RemoteCopies | undefined> {
    const branches = readRemoteBranches();
    if (!branches) {
      return undefined;
    }
    if ("error" in branches) {
      outputWarning(`${branches.error}. Branches are not compared with origin's.`);
      return undefined;
    }

    const openPullRequests = new Map<string, number>();
    for await (
      const pr of this.octokitPlus.getPullRequests({
        repo: this.repo,
        owner: this.owner,
        per_page: 100,
        state: "open",
      })
    ) {
      openPullRequests.set(pr.head.ref, pr.number);
    }

    return { branches, openPullRequests, isAncestor: isAncestorCommit };
  }

  private async getMergedPRsMap(): Promise<Map<string, PullRequest>> {
    const mergedPRs = new Map<string, PullRequest>();

    const pullRequests = this.octokitPlus.getPullRequests({
      repo: this.repo,
      owner: this.owner,
      per_page: 100,
      state: "closed",
      sort: "updated",
      direction: "desc",
    });

    for await (const pr of pullRequests) {
      // Only include merged PRs (closed-but-unmerged PRs also carry a merge_commit_sha)
      // PRs arrive most recently updated first; keep that one when a branch name was reused
      if (isPullRequestMerged(pr) && !mergedPRs.has(pr.head.ref)) {
        mergedPRs.set(pr.head.ref, pr);
      }
    }

    return mergedPRs;
  }
}
