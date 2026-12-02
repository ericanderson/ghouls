# Ghouls

<img src="logo.webp" alt="Ghouls Logo" width="200">

**Your local branch list is a graveyard. Ghouls clears it out.**

Every merged pull request leaves a branch behind on your machine. Ghouls asks GitHub which pull requests were actually merged, checks each local branch against them, and deletes only the branches that are safely done. Branches with unpushed work, open pull requests or new commits stay put, and Ghouls tells you why.

```
$ git branch
  feat/dark-mode
  feat/search-filters
  fix/login-redirect
  fix/typo-in-footer
  chore/bump-deps
  experiment/new-parser
* main

$ ghouls local --force
Found 5 local branches that can be safely deleted.

Kept: protected (1)
  main  current branch

Kept: other (1)
  experiment/new-parser  no merged PR, commits not in origin/main

Deleting 5 local branches:
  💀 Deleted: feat/dark-mode (#212)
  💀 Deleted: feat/search-filters (#219, squash/rebase-merged)
  💀 Deleted: fix/login-redirect (#220, squash/rebase-merged)
  💀 Deleted: fix/typo-in-footer (#224)
  💀 Deleted: chore/bump-deps (#227, squash/rebase-merged)

Summary:
  👻 Successfully deleted: 5 local branches
  Kept: 2

$ git branch
  experiment/new-parser
* main
```

Without `--force`, you first get a list of those branches, all selected, to untick any you want to keep. Squash merges and rebase merges are handled too: those are the branches `git branch -d` refuses to delete.

Ghouls also removes the git worktrees of merged branches (`ghouls worktrees`), wherever their folders are. Git refuses to delete a branch that is checked out in a worktree, so this frees those branches for `ghouls local`.

# Getting started

You need the [GitHub CLI](https://cli.github.com/) (`gh`), signed in with `gh auth login`. Ghouls uses its authentication, so there is nothing else to set up. If you don't have `gh` yet, see [Installing GitHub CLI](#installing-github-cli).

```bash
pnpm add -g ghouls
```

Then, from inside any clone of a GitHub repository:

```bash
ghouls all --dry-run   # see what would be cleaned up: remote branches, worktrees, local branches
ghouls all             # pick what to delete, then delete it
```

Nothing is deleted without you confirming it, unless you pass `--force`.

# What it does

| Command            | Cleans up                                             |
| ------------------ | ----------------------------------------------------- |
| `ghouls local`     | Local branches whose pull requests were merged        |
| `ghouls remote`    | Branches on GitHub whose pull requests were merged    |
| `ghouls worktrees` | Local worktrees whose work was merged (branches stay) |
| `ghouls all`       | All three: remote first, then worktrees, then local   |

Every command:

- detects the repository from the current directory's remote (github.com and GitHub Enterprise), or takes one explicitly: `ghouls local myorg/myrepo`;
- takes `--dry-run` to show what it would delete without deleting anything;
- takes `--force` to skip the selection and delete everything that is safe;
- takes `-v` / `--verbose` for scanning detail and, in a terminal, a progress bar.

Errors and skip reasons are always shown, never only in verbose mode. Errors go to stderr; everything else goes to stdout.

## Choosing what to delete

Without `--dry-run` or `--force`, Ghouls lists the branches it can delete, all selected, so you can untick any you want to keep before confirming with **Enter**. Press **Escape** to cancel instead: nothing is deleted and Ghouls exits with status 0. **Ctrl+C** also deletes nothing, and exits with status 130.

The selection needs a terminal. When stdin is not one (a script or CI), Ghouls stops with an error unless you pass `--dry-run` or `--force`.

In `ghouls all`, each phase shows its own selection. Cancelling any one stops the whole command: the phases after it do not run, and nothing in the cancelled phase is deleted (what you already confirmed in earlier phases stays deleted).

## What makes a branch safe to delete

A local branch is deleted only if it is not the current branch, no other worktree has it checked out (Git won't delete a branch a worktree is using, so Ghouls skips it and names the worktree), it is not protected, and one of these holds:

- **It is exactly what a merged pull request merged:** the pull request was merged (closed-but-unmerged ones don't count), the branch still points at its head, and it has no unpushed commits. This covers squash and rebase merges.
- **The default branch already holds all of it:** its tip is an ancestor of `origin/<default branch>`, the same test `git branch -d` uses, so nothing only the branch holds can be lost. This catches a local copy that is behind or past its pull request's head when the extra commits were merged too, and branches merged without a pull request. A branch with no commits of its own, whose tip is on the default branch's own history (such as a branch created from `main`), goes only once its reflog shows it was not created or moved in the last 7 days; until then it is kept (`no commits of its own, created or moved in the last 7 days`), since someone may have just created it to start work. This applies even when an old merged pull request used the same branch name; only a branch fast-forwarded to its own pull request's merge commit skips the wait. A branch whose reflog was expired counts as idle. One with no reflog at all (reflogs turned off) is judged by its tip commit's date instead, so a branch just created from the current default branch still waits. A branch whose reflog is the last way back to commits it no longer points at (for example after `git branch -f`) is kept. Only the name is lost: `git branch <name> <sha>` brings it back, because the commit stays in the default branch. The output labels these `merged into origin/main`.
- **A pull request closed without merging still holds all of it:** the branch is at exactly the head of a closed, unmerged pull request (whatever that pull request's branch was called), or behind the head of the closed pull request for its own name. GitHub keeps a pull request's commits even after its branch is deleted, so the work stays reachable from the pull request. A branch that only a branch on origin holds is not enough, since anyone can delete that branch later. A branch with an open pull request is kept (`open PR #N`). The output labels these `kept in closed PR #N`, which is where to find the work again.

Otherwise the branch is kept, and the output says why, in three groups, each with its count:

- **protected:** the current branch and protected branch names;
- **checked out in a worktree:** with the worktree's path, shown relative to the repository or with `~` where that is shorter. `ghouls worktrees` removes the merged ones, which frees their branches;
- **other:** with the reason, for example `open PR #205`, `no merged PR, commits not in origin/main`, or `SHA mismatch with PR head` for commits added after a squash merge.

Before checking, Ghouls runs `git fetch origin` (also with `--dry-run`; it only updates remote-tracking refs), so it compares against the default branch as it is now. If the fetch fails, it says so and skips the default-branch rule.

The **protected** branches are, by default, `main`, `master`, `develop`, `dev`, `staging`, `production`, `prod`, release branches and hotfix branches, and you can change the list (see [Configuration](#configuration)).

Ghouls deletes with `git branch -d` first. Git refuses a branch that HEAD and its upstream don't contain: squash- and rebase-merged branches whose remote branch is gone, and branches merged into `origin/<default branch>` while your local branch is behind it. For those, Ghouls force-deletes (`git branch -D`), but only if the branch still points at the commit it checked, and never a branch checked out in a worktree. Pull-request deletions forced this way are marked `squash/rebase-merged`.

`ghouls remote` deletes a branch on GitHub only if its pull request was merged and the branch is not protected.

## What makes a worktree safe to remove

`ghouls worktrees` looks at the worktrees git knows about for the current repository (`git worktree list`), not at folder names, so it finds them wherever they are. It never touches the main worktree and never deletes a branch: `ghouls local` does that afterwards, and `ghouls all` runs the two in that order.

It first runs `git fetch origin`, with `--dry-run` too, so the checks compare against the default branch as it is now. If the fetch fails, it stops without removing anything.

A worktree is removed only if all of these hold. Otherwise it is kept, and the output says which check failed first.

- **It is not locked** (`git worktree lock`).
- **Ghouls is not running inside it** (`current directory`).
- **No other worktree is inside it** (`contains worktree …`). Removing a worktree deletes its ignored folders too, so a worktree nested in, say, an ignored `.claude/worktrees/` would go with it.
- **It has commits of its own.** A worktree whose HEAD is on the default branch's first-parent line, such as one just created from `main`, looks merged but may be one an agent has just started in, so it is kept (`no commits of its own`).
- **It is merged.** Either its HEAD is an ancestor of `origin/<default branch>`, or its branch's newest pull request was merged and that pull request's head is exactly the worktree's HEAD. The second case covers squash and rebase merges; if you committed after the merge, the worktree is kept (`commits added after the PR merged`). A detached HEAD can only count as merged the first way.
- **A detached HEAD left no work behind.** If its HEAD history (reflog) reaches a commit that no branch, tag or other worktree does, such as one made on the detached HEAD before checking out something else, it is kept: removing the worktree deletes that history.
- **It is clean.** `git status --porcelain` is empty, untracked files included. Ignored files don't count. One exception: if the only changes are tracked files deleted from the working tree and not staged (`D`), nothing would be lost, since they are all in HEAD. Ghouls restores exactly those files from HEAD and then removes the worktree as usual. The output says `N deleted files restored first`. A staged deletion, or any other change alongside the deletions, keeps the worktree, and so does a deleted path where something else now sits (restoring would replace it) or a deleted submodule (git won't remove a worktree with submodules).
- **No process is using it.** No process has its working directory inside it, according to `lsof`. Without root, `lsof` sees only your own processes, which covers your shells, terminals and agents. If `lsof` can't run, the worktrees that reach this check are kept.
- **It is idle, and holds no other repository.** Nothing in it changed in the last 96 hours, and no folder inside it has its own `.git` (another clone, worktree or submodule). Folders named `node_modules` or `target` are not looked at, at any depth, and symlinks are not followed.

Ghouls removes worktrees with plain `git worktree remove`, never `git worktree remove --force`, so git still refuses one that is dirty, has untracked files or is locked. Ignored files, such as `node_modules/` and `target/`, are removed with the worktree. After you confirm the selection, Ghouls runs every check again on the worktrees you picked, since the selection may have stayed open a while, and keeps any that no longer pass. Right before removing each one, it checks that its HEAD has not moved and, for a worktree with deleted files, that those deletions are still its only changes. The `--force` flag of Ghouls only skips the selection.

Entries whose folder is already gone are listed as stale and cleared with `git worktree prune`. In the selection, they are a single item.

The [configuration](#configuration) does not apply to worktrees: removing a worktree never deletes its branch.

## More example output

`ghouls remote --dry-run`:

```
$ ghouls remote --dry-run myorg/myrepo
Found 3 remote branches that can be safely deleted.

Would delete 3 remote branches:
  [DRY RUN] Would delete: heads/fix/fe-nits (PR #1871)
  [DRY RUN] Would delete: heads/fix/collaborator-search (PR #1821)
  [DRY RUN] Would delete: heads/fix-yarn-for-1.24 (PR #1799)

Summary:
  Would delete: 3 remote branches
```

`ghouls worktrees --force`:

```
$ ghouls worktrees --force
Found 2 worktrees that can be safely removed.
Keeping 4 worktrees:
  - /Users/me/src/myrepo (main, main worktree)
  - /Users/me/src/myrepo/.claude/worktrees/search (feat/search, PR #231, not merged, PR is open)
  - /Users/me/src/myrepo/.worktrees/parser (experiment/parser, no commits of its own)
  - /Users/me/src/myrepo/.worktrees/login (fix/login, PR #220, in use by zsh (pid 4242))
Found 1 stale worktree entry whose folder is gone:
  - /private/tmp/old-fix (fix/old)

Removing 2 worktrees:
  💀 Removed: /Users/me/src/myrepo/.claude/worktrees/dark-mode (feat/dark-mode, PR #212)
  💀 Removed: /Users/me/src/myrepo__worktrees/bump-deps (chore/bump-deps, PR #227)

Pruning 1 stale worktree entry:
  💀 Pruned: /private/tmp/old-fix (fix/old, folder already gone)

Summary:
  👻 Successfully removed: 2 worktrees
  Pruned: 1 stale worktree entry
  Kept: 4
```

`ghouls all --force`:

```
$ ghouls all --force
👻 Starting combined branch cleanup...

=== Phase 1: Remote Branch Cleanup ===
Found 2 remote branches that can be safely deleted.

Deleting 2 remote branches:
  💀 Deleted: heads/feature/old-feature (PR #101)
  💀 Deleted: heads/fix/bug-123 (PR #102)

Summary:
  👻 Successfully deleted: 2 remote branches

=== Phase 2: Worktree Cleanup ===
Found 1 worktree that can be safely removed.
Keeping 1 worktree:
  - /Users/me/src/myrepo (main, main worktree)

Removing 1 worktree:
  💀 Removed: /Users/me/src/myrepo/.worktrees/bug-123 (fix/bug-123, PR #102)

Summary:
  👻 Successfully removed: 1 worktree
  Kept: 1

=== Phase 3: Local Branch Cleanup ===
Found 2 local branches that can be safely deleted.

Kept: protected (1)
  main  current branch

Deleting 2 local branches:
  💀 Deleted: feature/old-feature (#101)
  💀 Deleted: fix/bug-123 (#102)

Summary:
  👻 Successfully deleted: 2 local branches
  Kept: 1

=== Combined Cleanup Summary ===
Remote cleanup: ✅ Success
Worktree cleanup: ✅ Success
Local cleanup: ✅ Success
👻 All cleanup operations completed successfully!
```

If one phase of `ghouls all` hits errors, the other phases still run.

With `--verbose`, the output starts with the scanning detail:

```
$ ghouls local --dry-run --verbose
Scanning for local branches that can be safely deleted...
Found 7 local branches
Fetching merged pull requests from GitHub...
Found 42 merged pull requests
Found 3 local branches that can be safely deleted.
...
```

If a branch cannot be deleted, the error is printed (to stderr) and the summary counts the failure:

```
$ ghouls local --force
Found 2 local branches that can be safely deleted.

Deleting 2 local branches:
  Error deleting feature/user-auth: <error from git>
  💀 Deleted: fix/typo-fix (#124)

Summary:
  👻 Successfully deleted: 1 local branch
  Failed to delete: 1 local branch (see errors above)
  Kept: 0
```

# Configuration

Configuration is optional. It changes which branches are protected from deletion, and the same rules apply to `ghouls remote`, `ghouls local` and `ghouls all`. `ghouls worktrees` deletes no branches, so it does not use it.

## Configuration File Locations

Ghouls looks for configuration files in the following order (first found takes precedence):

1. **Environment variable**: `GHOULS_CONFIG=/path/to/config.json`. If set, this file must exist.
2. **Repository root**: `.config/ghouls.json`, relative to the top of the working tree (`git rev-parse --show-toplevel`, so linked worktrees and submodules use their own root)
3. **User home**: `~/.config/ghouls/config.json`

The first file that sets `protectedBranches` decides the list; lists from different files are not combined.

## Invalid Configuration Stops the Run

If a configuration file exists but cannot be read, is not valid JSON, or does not match the format below (including any unknown or misspelled key), Ghouls stops before deleting anything and prints every failing file with its problem. It never falls back to the defaults, because the broken file might be the one protecting your branches.

## Configuration Format

```json
{
  "protectedBranches": ["$GHOULS_DEFAULT", "production"]
}
```

`protectedBranches` is the only key. Any other key is an error.

## Configuration Options

### `protectedBranches` (optional array of strings)

List of branch names and patterns that should never be deleted (case-insensitive). Supports both exact branch names and [micromatch](https://github.com/micromatch/micromatch) glob patterns (e.g., `"release/**"`, `"hotfix-*"`). `*` does not cross a `/`; use `**` to match nested names such as `release/2024/q1`. Entries cannot be empty strings.

**Default protected branches**: `["main", "master", "develop", "dev", "staging", "production", "prod", "release/**", "release-*", "release-*/**", "hotfix/**"]`

### Always Protected

`main`, `master` and the repository's default branch (as reported by GitHub) are always protected. No configuration can remove them, not even an empty `protectedBranches` list or a list without `$GHOULS_DEFAULT`. If Ghouls cannot look up the default branch, it stops without deleting anything.

### Extending vs Replacing Default Protection

You can either **replace** the default protected branches, or **extend** them with additional custom branches using the `$GHOULS_DEFAULT` placeholder.

#### Replace (Default Behavior)

When you specify `protectedBranches` without the `$GHOULS_DEFAULT` placeholder, your configuration replaces the default protected branches:

```json
{
  "protectedBranches": ["production"]
}
```

This protects `production` plus the always-protected branches (`main`, `master` and the repository's default branch). The other defaults, such as `develop` and `release/**`, are no longer protected.

#### Extend with `$GHOULS_DEFAULT`

To keep all the default protected branches and add your own custom ones, use the `$GHOULS_DEFAULT` placeholder:

```json
{
  "protectedBranches": ["$GHOULS_DEFAULT", "custom-branch", "feature-*"]
}
```

The `$GHOULS_DEFAULT` placeholder gets expanded to include all default protected branches. You can position it anywhere in the array:

```json
{
  "protectedBranches": ["urgent-*", "$GHOULS_DEFAULT", "experimental"]
}
```

This approach is similar to Turborepo's `$TURBO_DEFAULT$` syntax and allows you to extend rather than replace the defaults.

The placeholder must be spelled exactly `$GHOULS_DEFAULT`. An entry that starts with `$` or contains `GHOULS_DEFAULT` in any other form (for example `$GHOULS_DEFAULTS` or `${GHOULS_DEFAULT}`) is a configuration error. Otherwise a typo would quietly replace the defaults instead of extending them.

### Benefits of Using `$GHOULS_DEFAULT`

- **Future-proof**: Automatically includes new default protections added in future Ghouls versions
- **Safer**: Reduces risk of accidentally removing important default protections
- **Cleaner**: Avoids duplicating the full list of default branches in your config
- **Flexible**: Can be positioned anywhere in your array for custom ordering

## Examples

### Replace with custom branches only

```json
{
  "protectedBranches": ["production", "staging"]
}
```

### Extend defaults with custom branches

```json
{
  "protectedBranches": ["$GHOULS_DEFAULT", "custom-branch", "feature-*"]
}
```

### Custom branches with defaults at the end

```json
{
  "protectedBranches": ["urgent-*", "experimental", "$GHOULS_DEFAULT"]
}
```

### Minimal protection (always-protected branches only)

```json
{
  "protectedBranches": []
}
```

### Use only defaults (explicit)

```json
{
  "protectedBranches": ["$GHOULS_DEFAULT"]
}
```

# Installing GitHub CLI

Ghouls needs the GitHub CLI (`gh`), installed and signed in (`gh auth login`). Here are the installation instructions for common platforms.

### Windows

```bash
# Using winget (recommended)
winget install --id GitHub.cli

# Using Chocolatey
choco install gh

# Using Scoop
scoop install gh
```

### macOS

```bash
# Using Homebrew (recommended)
brew install gh

# Using MacPorts
sudo port install gh

# Using Conda
conda install gh --channel conda-forge
```

### Linux

#### Ubuntu/Debian

```bash
# Add GitHub CLI repository
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null
sudo apt update
sudo apt install gh
```

#### Fedora/CentOS/RHEL

```bash
sudo dnf install gh
```

#### Arch Linux

```bash
sudo pacman -S github-cli
```

#### openSUSE/SUSE

```bash
sudo zypper install gh
```

For other platforms and more installation options, visit: https://cli.github.com/

# Development

The project uses TypeScript, pnpm and [Vitest](https://vitest.dev/).

```bash
pnpm install         # install dependencies
pnpm compile         # build
pnpm test            # run the tests
pnpm test:watch      # run the tests in watch mode
pnpm test:coverage   # generate a coverage report
```

Pull request titles must follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat: ...`, `fix: ...`, `docs: ...`). CI checks this, and merging to `main` releases a new version based on it.
