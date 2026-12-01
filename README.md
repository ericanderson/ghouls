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
Skipping 2 unsafe branches:
  - main (current branch)
  - experiment/new-parser (no merged PR)

Deleting 5 local branches:
  💀 Deleted: feat/dark-mode (#212)
  💀 Deleted: feat/search-filters (#219, squash/rebase-merged)
  💀 Deleted: fix/login-redirect (#220, squash/rebase-merged)
  💀 Deleted: fix/typo-in-footer (#224)
  💀 Deleted: chore/bump-deps (#227, squash/rebase-merged)

Summary:
  👻 Successfully deleted: 5 local branches
  Skipped (unsafe): 2

$ git branch
  experiment/new-parser
* main
```

Without `--force`, you first get a list of those branches, all selected, to untick any you want to keep. Squash merges and rebase merges are handled too: those are the branches `git branch -d` refuses to delete.

# Getting started

You need the [GitHub CLI](https://cli.github.com/) (`gh`), signed in with `gh auth login`. Ghouls uses its authentication, so there is nothing else to set up. If you don't have `gh` yet, see [Installing GitHub CLI](#installing-github-cli).

```bash
pnpm add -g ghouls
```

Then, from inside any clone of a GitHub repository:

```bash
ghouls all --dry-run   # see what would be cleaned up, remote and local
ghouls all             # pick what to delete, then delete it
```

Nothing is deleted without you confirming it, unless you pass `--force`.

# What it does

| Command         | Cleans up                                          |
| --------------- | -------------------------------------------------- |
| `ghouls local`  | Local branches whose pull requests were merged     |
| `ghouls remote` | Branches on GitHub whose pull requests were merged |
| `ghouls all`    | Both: remote first, then local                     |

Every command:

- detects the repository from the current directory's remote (github.com and GitHub Enterprise), or takes one explicitly: `ghouls local myorg/myrepo`;
- takes `--dry-run` to show what it would delete without deleting anything;
- takes `--force` to skip the selection and delete everything that is safe;
- takes `-v` / `--verbose` for scanning detail and, in a terminal, a progress bar.

Errors and skip reasons are always shown, never only in verbose mode. Errors go to stderr; everything else goes to stdout.

## Choosing what to delete

Without `--dry-run` or `--force`, Ghouls lists the branches it can delete, all selected, so you can untick any you want to keep before confirming with **Enter**. Press **Escape** to cancel instead: nothing is deleted and Ghouls exits with status 0. **Ctrl+C** also deletes nothing, and exits with status 130.

The selection needs a terminal. When stdin is not one (a script or CI), Ghouls stops with an error unless you pass `--dry-run` or `--force`.

In `ghouls all`, each phase shows its own selection. Cancelling either one stops the whole command: cancelling the remote selection means the local phase does not run, and cancelling the local selection deletes no local branches (remote branches you already confirmed stay deleted).

## What makes a branch safe to delete

A local branch is deleted only if all of these hold. Otherwise it is skipped, and the output says which check failed.

- **Its pull request was merged.** Closed-but-unmerged pull requests don't count.
- **It still points at the pull request's head.** If you committed to the branch after the pull request was merged, it is kept (`SHA mismatch with PR head`).
- **It has no unpushed commits.**
- **It is not the current branch, and no other worktree has it checked out.** Git won't delete a branch that a worktree is using, so Ghouls skips it and names the worktree.
- **It is not protected.** By default `main`, `master`, `develop`, `dev`, `staging`, `production`, `prod`, release branches and hotfix branches are protected, and you can change the list (see [Configuration](#configuration)).

Ghouls deletes with `git branch -d` first. Git refuses squash- and rebase-merged branches whose remote branch is gone, because their commits never land on the base branch. For those, Ghouls force-deletes (`git branch -D`), but only if the branch still points at the merged pull request's head, and never a branch checked out in a worktree. The output marks these as `squash/rebase-merged`.

`ghouls remote` deletes a branch on GitHub only if its pull request was merged and the branch is not protected.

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

=== Phase 2: Local Branch Cleanup ===
Found 2 local branches that can be safely deleted.
Skipping 1 unsafe branch:
  - main (current branch)

Deleting 2 local branches:
  💀 Deleted: feature/old-feature (#101)
  💀 Deleted: fix/bug-123 (#102)

Summary:
  👻 Successfully deleted: 2 local branches
  Skipped (unsafe): 1

=== Combined Cleanup Summary ===
Remote cleanup: ✅ Success
Local cleanup: ✅ Success
👻 All cleanup operations completed successfully!
```

If one phase of `ghouls all` hits errors, the other phase still runs.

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
  Skipped (unsafe): 0
```

# Configuration

Configuration is optional. It changes which branches are protected from deletion, and the same rules apply to `ghouls remote`, `ghouls local` and `ghouls all`.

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
