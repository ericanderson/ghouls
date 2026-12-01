import ProgressBar from "progress";
import type { CommandModule } from "yargs";
import type { OctokitPlus, PullRequest } from "../OctokitPlus.js";
import { createOctokitPlus } from "../utils/createOctokitPlus.js";
import { getGitRemote } from "../utils/getGitRemote.js";
import { getRepositoryRoot } from "../utils/localGitOperations.js";
import {
  isVerbose,
  output,
  outputError,
  outputSummary,
  setOutputOptions,
  verboseOutput,
} from "../utils/outputFormatter.js";
import { promptWithCancel } from "../utils/promptWithCancel.js";
import {
  fetchOrigin,
  getFirstParentCommits,
  hasCommitsOnlyInHeadHistory,
  isAncestor,
  listProcessWorkingDirectories,
  listWorktrees,
  type ProcessInfo,
  pruneWorktrees,
  readLocalChanges,
  removeWorktree,
  resolveCommit,
  scanTree,
  toRealPath,
  type WorktreeEntry,
} from "../utils/worktreeOperations.js";
import {
  evaluateWorktree,
  isInsideDirectory,
  type WorktreeFacts,
  type WorktreeVerdict,
} from "../utils/worktreeSafetyChecks.js";

/**
 * Formats a worktree count with the right plural, e.g. "1 worktree" or "2 worktrees".
 */
export function countWorktrees(count: number): string {
  return `${count} worktree${count === 1 ? "" : "s"}`;
}

const countStaleEntries = (count: number) => `${count} stale worktree entr${count === 1 ? "y" : "ies"}`;

/**
 * "path (branch, PR #12)", or "path (detached)" for a detached HEAD.
 */
function describeWorktree(entry: WorktreeEntry, pr?: PullRequest, reason?: string): string {
  const details = [entry.branch ?? "detached"];
  if (pr) {
    details.push(`PR #${pr.number}`);
  }
  if (reason) {
    details.push(reason);
  }
  return `${entry.path} (${details.join(", ")})`;
}

/**
 * "3 deleted files restored first", for a worktree whose only changes are deleted tracked files.
 */
function describeRestore(restore: string[] | undefined): string | undefined {
  if (!restore || restore.length === 0) {
    return undefined;
  }
  return `${restore.length} deleted file${restore.length === 1 ? "" : "s"} restored first`;
}

/**
 * What a run needs from outside: overridable in tests so they don't depend on the clock or on lsof.
 */
export interface PruneWorktreesEnvironment {
  /** The directory ghouls runs in; defaults to process.cwd() */
  cwd?: string;
  /** The current time in milliseconds; defaults to Date.now() */
  now?: () => number;
  /** Lists the working directory of running processes; defaults to lsof */
  listProcesses?: () => ProcessInfo[];
}

/**
 * Looks up the facts the safety checks need from git, the file system and lsof. Slow lookups (the first-parent
 * history, the process list) run once and only when a check needs them.
 */
function createWorktreeFacts(
  cwd: string,
  defaultRef: string,
  newestPullRequests: Map<string, PullRequest>,
  listProcesses: () => ProcessInfo[],
): WorktreeFacts {
  const ancestry = new Map<string, boolean>();
  let firstParentCommits: Set<string> | undefined;
  let processes: { list: ProcessInfo[] } | { error: unknown } | undefined;

  const isAncestorOfDefaultBranch = (sha: string) => {
    let result = ancestry.get(sha);
    if (result === undefined) {
      result = isAncestor(cwd, sha, defaultRef);
      ancestry.set(sha, result);
    }
    return result;
  };

  return {
    isAncestorOfDefaultBranch,
    // Only an ancestor can be on the first-parent line, so the full history is read only when needed
    isOnFirstParentLine: sha => {
      if (!isAncestorOfDefaultBranch(sha)) {
        return false;
      }
      firstParentCommits ??= getFirstParentCommits(cwd, defaultRef);
      return firstParentCommits.has(sha);
    },
    newestPullRequest: branch => newestPullRequests.get(branch),
    readLocalChanges,
    hasCommitsOnlyInHeadHistory,
    processesUsing: worktreeRealPath => {
      if (!processes) {
        try {
          processes = { list: listProcesses() };
        } catch (error) {
          processes = { error };
        }
      }
      if ("error" in processes) {
        throw processes.error;
      }
      return processes.list.filter(info => isInsideDirectory(info.cwd, worktreeRealPath));
    },
    scanTree,
  };
}

export const pruneWorktreesCommand: CommandModule = {
  handler: async (args: any) => {
    setOutputOptions({ verbose: Boolean(args.verbose) });

    let owner: string;
    let repo: string;

    // Worktrees always belong to the repository in the current directory, even when owner/repo is given
    if (!getRepositoryRoot()) {
      throw new Error("This command must be run from within a git repository.");
    }

    if (args.repo) {
      owner = args.repo.owner;
      repo = args.repo.repo;
    } else {
      const gitRemote = getGitRemote();
      if (!gitRemote) {
        throw new Error(
          "No repo specified and unable to detect from git remote. Please run from a git repository or specify owner/repo.",
        );
      }
      owner = gitRemote.owner;
      repo = gitRemote.repo;
    }

    await new PruneWorktrees(createOctokitPlus(), Boolean(args.dryRun), Boolean(args.force), owner, repo).perform();
  },
  command: "worktrees [repo]",
  describe: "Remove local worktrees whose branches were merged",
  builder: yargs =>
    yargs
      .env("GHOULS")
      .option("dry-run", {
        type: "boolean",
        description: "Perform a dry run (show what would be removed)",
      })
      .option("force", {
        type: "boolean",
        description: "Skip interactive mode and remove all safe worktrees automatically",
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

type Selection = { kind: "remove"; entry: WorktreeEntry; pr?: PullRequest; restore?: string[] } | { kind: "prune" };

export class PruneWorktrees {
  private readonly cwd: string;
  private readonly now: () => number;
  private readonly listProcesses: () => ProcessInfo[];

  constructor(
    private octokitPlus: Pick<OctokitPlus, "getDefaultBranch" | "getPullRequests">,
    private dryRun: boolean,
    private force: boolean,
    private owner: string,
    private repo: string,
    environment: PruneWorktreesEnvironment = {},
  ) {
    this.cwd = environment.cwd ?? process.cwd();
    this.now = environment.now ?? Date.now;
    this.listProcesses = environment.listProcesses ?? listProcessWorkingDirectories;
  }

  public async perform() {
    verboseOutput("Scanning for worktrees that can be safely removed...");

    const worktrees = listWorktrees(this.cwd);
    const linked = worktrees.filter(entry => !entry.isMain);
    verboseOutput(`Found ${countWorktrees(linked.length)} besides the main one`);

    if (linked.length === 0) {
      output("No worktrees found besides the main one.");
      return;
    }

    // The default branch decides what "merged" means; GitHub's answer, not a guess at "main"
    const defaultBranch = await this.octokitPlus.getDefaultBranch(this.owner, this.repo);
    const defaultRef = `refs/remotes/origin/${defaultBranch}`;

    // Check against the default branch as it is now, not as of the last fetch. Also in a dry run: a fetch only
    // updates remote-tracking refs. If it fails, nothing is removed.
    verboseOutput("Fetching origin...");
    fetchOrigin(this.cwd);

    if (!resolveCommit(this.cwd, defaultRef)) {
      throw new Error(`origin/${defaultBranch} does not exist after git fetch origin`);
    }

    const branches = new Set(
      linked.filter(entry => entry.branch && !entry.prunable).map(entry => entry.branch!),
    );
    let newestPullRequests = new Map<string, PullRequest>();
    if (branches.size > 0) {
      verboseOutput("Fetching pull requests from GitHub...");
      newestPullRequests = await this.getNewestPullRequests(branches);
      verboseOutput(`Found pull requests for ${newestPullRequests.size} of ${branches.size} worktree branches`);
    }

    const facts = createWorktreeFacts(this.cwd, defaultRef, newestPullRequests, this.listProcesses);
    const options = this.checkOptions(worktrees);

    const removable: Array<{ entry: WorktreeEntry; pr?: PullRequest; restore?: string[] }> = [];
    const stale: WorktreeEntry[] = [];
    const kept: Array<{ entry: WorktreeEntry; verdict: Extract<WorktreeVerdict, { action: "keep" }> }> = [];

    for (const entry of worktrees) {
      verboseOutput(`Checking ${entry.path}...`);
      const verdict = evaluateWorktree(entry, facts, options);
      if (verdict.action === "remove") {
        removable.push({ entry, pr: verdict.pr, restore: verdict.restore });
      } else if (verdict.action === "prune") {
        stale.push(entry);
      } else {
        kept.push({ entry, verdict });
      }
    }

    if (removable.length === 0) {
      output("No worktrees are safe to remove.");
    } else {
      output(`Found ${countWorktrees(removable.length)} that can be safely removed.`);
    }

    // Always say why a worktree is kept, like the skip reasons of `ghouls local`
    if (kept.length > 0) {
      output(`Keeping ${countWorktrees(kept.length)}:`);
      for (const { entry, verdict } of kept) {
        output(`  - ${describeWorktree(entry, verdict.pr, verdict.reason)}`);
      }
    }

    if (stale.length > 0) {
      output(`Found ${countStaleEntries(stale.length)} whose folder is gone:`);
      for (const entry of stale) {
        output(`  - ${describeWorktree(entry)}`);
      }
    }

    if (removable.length === 0 && stale.length === 0) {
      return;
    }

    let selections: Selection[] = [
      ...removable.map(({ entry, pr, restore }): Selection => ({ kind: "remove", entry, pr, restore })),
      ...(stale.length > 0 ? [{ kind: "prune" } as const] : []),
    ];

    if (!this.force && !this.dryRun) {
      const choices = selections.map(selection => ({
        name: selection.kind === "remove"
          ? describeWorktree(selection.entry, selection.pr, describeRestore(selection.restore))
          : `Prune ${countStaleEntries(stale.length)} (folder already gone)`,
        value: selection,
        checked: true,
      }));

      // Escape or Ctrl+C rejects with PromptCancelledError, which ends the command before anything is removed
      const { selected } = await promptWithCancel<{ selected: Selection[] }>([
        {
          type: "checkbox",
          name: "selected",
          message: "👻 Select worktrees to remove (Escape to cancel):",
          choices,
          pageSize: 20,
        },
      ]);

      if (selected.length === 0) {
        output("No worktrees selected for removal.");
        return;
      }
      selections = selected;
    }

    let toRemove = selections.filter((s): s is Extract<Selection, { kind: "remove" }> => s.kind === "remove");
    const prune = selections.some(s => s.kind === "prune");

    const results = { removed: 0, failed: 0, pruned: 0, pruneFailed: 0, keptOnRecheck: 0 };

    // The selection can stay open for any length of time: check the chosen worktrees again, with a fresh worktree
    // list, process list and clock, so one that became busy, changed, or got a worktree nested in it is kept
    if (toRemove.length > 0 && !this.force && !this.dryRun) {
      toRemove = this.recheck(toRemove, defaultRef, newestPullRequests, results);
    }

    if (toRemove.length > 0) {
      output(`\n${this.dryRun ? "Would remove" : "Removing"} ${countWorktrees(toRemove.length)}:`);
      this.removeAll(toRemove, results);
    }

    if (prune) {
      output(`\n${this.dryRun ? "Would prune" : "Pruning"} ${countStaleEntries(stale.length)}:`);
      this.pruneStale(stale, results);
    }

    const summaryItems: string[] = [];
    if (this.dryRun) {
      summaryItems.push(`Would remove: ${countWorktrees(results.removed)}`);
      if (prune) {
        summaryItems.push(`Would prune: ${countStaleEntries(results.pruned)}`);
      }
    } else {
      summaryItems.push(`${results.removed > 0 ? "👻 " : ""}Successfully removed: ${countWorktrees(results.removed)}`);
      if (prune) {
        summaryItems.push(`Pruned: ${countStaleEntries(results.pruned)}`);
      }
    }
    if (results.failed > 0) {
      summaryItems.push(`Failed to remove: ${countWorktrees(results.failed)} (see errors above)`);
    }
    if (results.pruneFailed > 0) {
      summaryItems.push(`Failed to prune: ${countStaleEntries(results.pruneFailed)} (see errors above)`);
    }
    summaryItems.push(`Kept: ${kept.length + results.keptOnRecheck}`);

    outputSummary(summaryItems);
  }

  private checkOptions(worktrees: WorktreeEntry[]) {
    return {
      now: this.now(),
      currentDirectory: toRealPath(this.cwd),
      worktreeRealPaths: worktrees.map(entry => entry.realPath),
    };
  }

  /**
   * Runs every check again on the selected worktrees and returns the ones still safe to remove, reporting the rest.
   */
  private recheck(
    toRemove: Array<{ kind: "remove"; entry: WorktreeEntry; pr?: PullRequest; restore?: string[] }>,
    defaultRef: string,
    newestPullRequests: Map<string, PullRequest>,
    results: { keptOnRecheck: number },
  ) {
    const worktrees = listWorktrees(this.cwd);
    const facts = createWorktreeFacts(this.cwd, defaultRef, newestPullRequests, this.listProcesses);
    const options = this.checkOptions(worktrees);

    return toRemove.flatMap(selection => {
      const current = worktrees.find(entry => entry.realPath === selection.entry.realPath);
      const verdict = current
        ? evaluateWorktree(current, facts, options)
        : { action: "keep" as const, reason: "no longer listed by git" };

      if (verdict.action === "remove" && current?.head === selection.entry.head) {
        // The files to restore are the ones deleted now, which the removal checks once more
        return [{ ...selection, restore: verdict.restore }];
      }

      const reason = verdict.action === "keep"
        ? verdict.reason
        : verdict.action === "prune"
        ? "folder is gone"
        : "HEAD moved";
      output(
        `  Keeping ${describeWorktree(selection.entry, selection.pr, reason)}: changed while the selection was open`,
      );
      results.keptOnRecheck++;
      return [];
    });
  }

  private removeAll(
    toRemove: Array<{ entry: WorktreeEntry; pr?: PullRequest; restore?: string[] }>,
    results: { removed: number; failed: number },
  ) {
    // The progress bar is verbose-only detail, and needs a TTY (see `ghouls local`)
    let bar: ProgressBar | null = null;
    if (isVerbose() && process.stderr.isTTY) {
      bar = new ProgressBar(":bar :worktree (:current/:total)", {
        total: toRemove.length,
        width: 30,
        stream: process.stderr,
      });
    }

    const report = (message: string, isError = false) => {
      if (bar) {
        bar.interrupt(message);
      } else if (isError) {
        outputError(`  ${message}`);
      } else {
        output(`  ${message}`);
      }
    };

    for (const { entry, pr, restore } of toRemove) {
      const label = describeWorktree(entry, pr, describeRestore(restore));
      bar?.update((results.removed + results.failed) / toRemove.length, { worktree: entry.path });

      if (this.dryRun) {
        report(`[DRY RUN] Would remove: ${label}`);
        results.removed++;
        continue;
      }

      try {
        removeWorktree(this.cwd, entry.path, entry.head!, restore);
        report(`💀 Removed: ${label}`);
        results.removed++;
      } catch (error) {
        report(`Error removing ${entry.path}: ${error instanceof Error ? error.message : String(error)}`, true);
        results.failed++;
      }
    }

    if (bar) {
      bar.update(1, { worktree: "" });
      bar.terminate();
    }
  }

  private pruneStale(stale: WorktreeEntry[], results: { pruned: number; pruneFailed: number }) {
    if (this.dryRun) {
      for (const entry of stale) {
        output(`  [DRY RUN] Would prune: ${describeWorktree(entry, undefined, "folder already gone")}`);
        results.pruned++;
      }
      return;
    }

    let stillListed: Set<string>;
    try {
      pruneWorktrees(this.cwd);
      stillListed = new Set(listWorktrees(this.cwd).map(entry => entry.path));
    } catch (error) {
      for (const entry of stale) {
        outputError(`  Error pruning ${entry.path}: ${error instanceof Error ? error.message : String(error)}`);
        results.pruneFailed++;
      }
      return;
    }

    for (const entry of stale) {
      if (stillListed.has(entry.path)) {
        outputError(`  Error pruning ${entry.path}: still listed after git worktree prune`);
        results.pruneFailed++;
      } else {
        output(`  💀 Pruned: ${describeWorktree(entry, undefined, "folder already gone")}`);
        results.pruned++;
      }
    }
  }

  /**
   * The newest pull request of each branch, merged or not, fetched in one pass. Pull requests arrive newest first,
   * so the first one seen for a branch is its newest, and the pass stops once every branch has one.
   */
  private async getNewestPullRequests(branches: Set<string>): Promise<Map<string, PullRequest>> {
    const newest = new Map<string, PullRequest>();

    const pullRequests = this.octokitPlus.getPullRequests({
      owner: this.owner,
      repo: this.repo,
      per_page: 100,
      state: "all",
      sort: "created",
      direction: "desc",
    });

    for await (const pr of pullRequests) {
      if (branches.has(pr.head.ref) && !newest.has(pr.head.ref)) {
        newest.set(pr.head.ref, pr);
        if (newest.size === branches.size) {
          break;
        }
      }
    }

    return newest;
  }
}
