import type { GhoulsConfig } from "./GhoulsConfig.js";

/**
 * Default protected branch names and patterns (case-insensitive)
 * Supports both exact names and glob patterns
 */
export const DEFAULT_PROTECTED_BRANCHES = [
  // Exact branch names
  "main",
  "master",
  "develop",
  "dev",
  "staging",
  "production",
  "prod",
  // Glob patterns for release and hotfix branches. `**` also covers nested names such as release/2024/q1.
  "release/**",
  "release-*",
  "release-*/**",
  "hotfix/**",
] as const;

/**
 * Branch names that stay protected whatever the configuration says.
 * The repository's default branch is added to these at run time.
 */
export const MINIMUM_PROTECTED_BRANCHES = ["main", "master"] as const;

/**
 * Placeholder string that can be used in protectedBranches array to include default branches
 */
export const GHOULS_DEFAULT_PLACEHOLDER = "$GHOULS_DEFAULT";

/**
 * Expands $GHOULS_DEFAULT placeholder in protected branches array
 * Replaces all instances of $GHOULS_DEFAULT with the actual default protected branches
 * and removes duplicates while preserving order
 */
export function expandDefaultPlaceholder(branches: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  for (const branch of branches) {
    if (branch === GHOULS_DEFAULT_PLACEHOLDER) {
      // Insert default branches, skipping any we've already seen
      for (const defaultBranch of DEFAULT_PROTECTED_BRANCHES) {
        if (!seen.has(defaultBranch)) {
          result.push(defaultBranch);
          seen.add(defaultBranch);
        }
      }
    } else if (!seen.has(branch)) {
      // Add custom branch if not already seen
      result.push(branch);
      seen.add(branch);
    }
  }

  return result;
}

/**
 * Default configuration
 */
export const DEFAULT_CONFIG: Required<GhoulsConfig> = {
  protectedBranches: [...DEFAULT_PROTECTED_BRANCHES],
};

/**
 * Repository-level configuration file, relative to the repository root
 */
export const CONFIG_FILE_NAMES = [
  ".config/ghouls.json",
] as const;

/**
 * Merge multiple configurations with precedence rules
 */
export function mergeConfigs(
  ...configs: Array<GhoulsConfig | undefined>
): GhoulsConfig {
  const merged: GhoulsConfig = {};

  for (const config of configs) {
    if (!config) continue;

    // Protected branches: first config wins (replace, don't merge)
    if (config.protectedBranches !== undefined && merged.protectedBranches === undefined) {
      merged.protectedBranches = [...config.protectedBranches];
    }
  }

  return merged;
}

/**
 * The protection rules a run applies, shared by local and remote pruning
 */
export interface EffectiveConfig {
  /**
   * Glob patterns from the configuration with $GHOULS_DEFAULT expanded, or the defaults when no
   * configuration sets protectedBranches
   */
  protectedBranches: string[];
  /**
   * Exact branch names (compared case-insensitively) that no configuration can unprotect:
   * main, master and the repository's default branch
   */
  alwaysProtectedBranches: string[];
}

/**
 * Get effective configuration by merging with defaults
 * Handles $GHOULS_DEFAULT placeholder expansion in protectedBranches and adds the minimum
 * protection (main, master and the repository's default branch, when known)
 */
export function getEffectiveConfig(config?: GhoulsConfig, defaultBranch?: string): EffectiveConfig {
  const protectedBranches = config?.protectedBranches === undefined
    ? [...DEFAULT_PROTECTED_BRANCHES]
    : expandDefaultPlaceholder(config.protectedBranches);

  const alwaysProtectedBranches: string[] = [...MINIMUM_PROTECTED_BRANCHES];
  if (defaultBranch && !alwaysProtectedBranches.some(name => name.toLowerCase() === defaultBranch.toLowerCase())) {
    alwaysProtectedBranches.push(defaultBranch);
  }

  return {
    protectedBranches,
    alwaysProtectedBranches,
  };
}
