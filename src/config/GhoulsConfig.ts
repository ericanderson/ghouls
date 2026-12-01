import { z } from "zod/v4";

/**
 * Complete Ghouls configuration schema.
 * Strict: an unknown or misspelled key is an error, not something to silently ignore.
 */

const PLACEHOLDER = "$GHOULS_DEFAULT";

export const GhoulsConfig = z.object({
  protectedBranches: z.array(
    z.string()
      .min(1, "Branch name cannot be empty")
      // A mistyped placeholder ("$GHOULS_DEFAULTS", "GHOULS_DEFAULT", "${GHOULS_DEFAULT}") would otherwise be
      // taken as a literal pattern, and the list would silently replace the defaults instead of extending them.
      .refine(
        entry => entry === PLACEHOLDER || !(entry.startsWith("$") || entry.toUpperCase().includes("GHOULS_DEFAULT")),
        { message: `Looks like a mistyped placeholder; did you mean "${PLACEHOLDER}"?` },
      ),
  ).optional(),
}).strict();

/**
 * Complete Ghouls configuration structure
 */
export interface GhoulsConfig {
  /**
   * List of branch names and patterns that should never be deleted (case-insensitive)
   * Supports both exact branch names and glob patterns (e.g., "release/**", "hotfix-*")
   *
   * Special placeholder "$GHOULS_DEFAULT" can be used to include the default protected
   * branches in addition to custom ones:
   * ```json
   * {
   *   "protectedBranches": ["$GHOULS_DEFAULT", "custom-branch", "feature/**"]
   * }
   * ```
   *
   * If "$GHOULS_DEFAULT" is not used, the specified branches replace the defaults.
   * `main`, `master` and the repository's default branch stay protected either way.
   */
  protectedBranches?: string[];
}
