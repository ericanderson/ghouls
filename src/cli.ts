import sourceMapSupport from "source-map-support";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { pruneAllCommand } from "./commands/PruneAll.js";
import { pruneLocalBranchesCommand } from "./commands/PruneLocalBranches.js";
import { prunePullRequestsCommand } from "./commands/PrunePullRequests.js";
import { pruneWorktreesCommand } from "./commands/PruneWorktrees.js";
import { withCancelHandling } from "./utils/promptWithCancel.js";
sourceMapSupport.install();

export default function cli() {
  process.on("unhandledRejection", console.log);
  yargs(hideBin(process.argv))
    .usage("👻 $0 <cmd> [args]\n\nGhouls: clean up the branches of merged pull requests")
    .demandCommand()
    .command(withCancelHandling(prunePullRequestsCommand))
    .command(withCancelHandling(pruneLocalBranchesCommand))
    .command(withCancelHandling(pruneWorktreesCommand))
    .command(withCancelHandling(pruneAllCommand))
    .help().argv;
}
