# Ghouls

<img src="logo.webp" alt="Ghouls Logo" width="200">

The ghouls can help you.

# Breaking Changes

## v2.0.0

- **Command names have changed:**
  - `prunePullRequests` → `remote`
  - `pruneLocalBranches` → `local`

  If you have scripts using the old commands, please update them to use the new shorter names.

# Getting started

## Install

`pnpm add -g ghouls`

## Authentication

Ghouls uses GitHub CLI authentication. Make sure you have the GitHub CLI (`gh`) installed and authenticated:

```bash
# Authenticate with GitHub CLI
gh auth login
```

That's it! Ghouls will automatically use your existing GitHub CLI authentication.

## Installing GitHub CLI

If you don't have GitHub CLI installed, here are the installation instructions for all platforms:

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

# Commands

## Delete remote branches

Safely deletes remote branches that have been merged via pull requests. Protected branches (see [Configuration](#configuration)) are never deleted.

Run from within a git repository (auto-detects repo):

```bash
ghouls remote --dry-run
```

The auto-detection feature works with both github.com and GitHub Enterprise repositories, automatically detecting the repository owner/name from the remote URL.

Or specify a repository explicitly:

```bash
ghouls remote --dry-run myorg/myrepo
```

### Interactive Mode

Without `--dry-run` or `--force`, `ghouls remote` lists the branches it can delete, all selected, so you can untick any you want to keep before confirming with **Enter**. Press **Escape** to cancel instead: nothing is deleted and ghouls exits with status 0. **Ctrl+C** also deletes nothing, and exits with status 130. The selection needs a terminal: when stdin is not one (a script or CI), ghouls stops with an error unless you pass `--dry-run` or `--force`.

```
$ ghouls remote myorg/myrepo
#1871 - Deleting remote: heads/fix/fe-nits
#1821 - Deleting remote: heads/fix/collaborator-search
#1799 - Deleting remote: heads/fix-yarn-for-1.24
#1758 - Skipping remote: heads/ml/search-polish (mismatched refs)
...
```

## Delete local branches

Safely deletes local branches that have been merged via pull requests. This command includes comprehensive safety checks to protect important branches and work in progress.

Run from within a git repository (auto-detects repo):

```bash
ghouls local --dry-run
```

Or specify a repository explicitly:

```bash
ghouls local --dry-run myorg/myrepo
```

### Interactive Mode

Without `--dry-run` or `--force`, `ghouls local` lists the branches it can delete, all selected, so you can untick any you want to keep before confirming with **Enter**. Press **Escape** to cancel instead: nothing is deleted and ghouls exits with status 0. **Ctrl+C** also deletes nothing, and exits with status 130. The selection needs a terminal: when stdin is not one (a script or CI), ghouls stops with an error unless you pass `--dry-run` or `--force`.

### Safety Features

The `local` command includes several safety checks to prevent accidental deletion of important branches:

- **Current branch protection**: Never deletes the currently checked out branch
- **Protected branch names**: By default protects `main`, `master`, `develop`, `dev`, `staging`, `production`, and `prod` branches
- **Release and hotfix branch protection**: By default protects release branches (`release/**`, `release-*`, `release-*/**`) and hotfix branches (`hotfix/**`), including nested names such as `release/2024/q1`
- **Configurable**: The protected list can be changed per repository or per user; `main`, `master` and the repository's default branch stay protected regardless (see [Configuration](#configuration))
- **SHA verification**: Only deletes branches where the local SHA matches the pull request head SHA
- **Merge verification**: Only considers pull requests that were actually merged (not just closed)
- **Unpushed commits protection**: Skips branches that have unpushed commits
- **Dry-run mode**: Use `--dry-run` to see what would be deleted without making changes

### Example Output

```
$ ghouls local --dry-run

Scanning for local branches that can be safely deleted...
Found 15 local branches
Fetching merged pull requests from GitHub...
Found 42 merged pull requests

Branch Analysis:
  Safe to delete: 3
  Unsafe to delete: 12

Skipping unsafe branches:
  - main (protected branch)
  - feature/wip-work (2 unpushed commits)
  - fix/critical-bug (current branch)
  - fix/emergency (SHA mismatch with PR head)

Would delete 3 branches:
[DRY RUN] Would delete: feature/user-auth (#123)
[DRY RUN] Would delete: fix/typo-fix (#124)
[DRY RUN] Would delete: refactor/cleanup (#125)

Summary:
  Would delete: 3 branches
  Skipped (unsafe): 12
```

## Delete both remote and local branches

The `all` command combines both remote and local branch cleanup in a single operation, running them in sequence for maximum efficiency.

Run from within a git repository (auto-detects repo):

```bash
ghouls all --dry-run
```

Or specify a repository explicitly:

```bash
ghouls all --dry-run myorg/myrepo
```

### Interactive Mode

Without `--dry-run` or `--force`, each phase shows its own selection, as `ghouls remote` and `ghouls local` do. Pressing **Escape** in either one stops the whole command and returns you to the shell with status 0: cancelling the remote selection means the local phase does not run, and cancelling the local selection deletes no local branches (remote branches you already confirmed stay deleted). **Ctrl+C** stops the same way, with status 130.

### Execution Order

The command executes in two phases:

1. **Remote cleanup**: Deletes merged remote branches first
2. **Local cleanup**: Then deletes corresponding local branches

Even if one phase encounters errors, the command will continue with the next phase to ensure maximum cleanup.

### Example Output

```
$ ghouls all

🚀 Starting combined branch cleanup...

=== Phase 1: Remote Branch Cleanup ===
Scanning for remote branches that can be safely deleted...
Found 5 branches that can be deleted.
Deleted: heads/feature/old-feature (PR #101)
Deleted: heads/fix/bug-123 (PR #102)
...

=== Phase 2: Local Branch Cleanup ===
Scanning for local branches that can be safely deleted...
Found 8 local branches
Branch Analysis:
  Safe to delete: 3
  Unsafe to delete: 5
Deleted: feature/old-feature (#101)
Deleted: fix/bug-123 (#102)
...

=== Combined Cleanup Summary ===
Remote cleanup: ✅ Success
Local cleanup: ✅ Success

✅ All cleanup operations completed successfully!
```

# Development

## Testing

The project uses Vitest for comprehensive unit testing.

### Run tests

```bash
pnpm test
```

### Run tests in watch mode

```bash
pnpm test:watch
```

### Generate coverage reports

```bash
pnpm test:coverage
```

The test suite includes comprehensive unit tests covering all core functionality, utilities, and edge cases.

# Configuration

Ghouls supports optional configuration to customize which branches are protected from deletion. The same rules apply to `ghouls remote`, `ghouls local` and `ghouls all`.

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
