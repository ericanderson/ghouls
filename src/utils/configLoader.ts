/**
 * Configuration file discovery and loading for Ghouls
 *
 * Loading fails closed: a configuration file that exists but cannot be read, parsed or validated
 * stops the run. Ghouls never falls back to the defaults in that case, because the broken file may
 * be the one protecting a branch.
 */

import { readFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { formatZodErrors } from "../config/formatZodErrors.js";
import { CONFIG_FILE_NAMES, mergeConfigs } from "../config/getEffectiveConfig.js";
import { GhoulsConfig } from "../config/GhoulsConfig.js";
import { getRepositoryRoot } from "./localGitOperations.js";

/**
 * A single configuration file that exists but cannot be used
 */
export class ConfigLoadError extends Error {
  constructor(
    message: string,
    public readonly path: string,
    public readonly cause?: Error,
    public readonly validationErrors?: string[],
  ) {
    super(message);
    this.name = "ConfigLoadError";
  }
}

/**
 * Thrown by loadConfig when any configuration file fails to load. Lists every failing file.
 */
export class InvalidConfigError extends Error {
  constructor(public readonly failures: ConfigLoadError[]) {
    super(
      [
        "Invalid ghouls configuration, so nothing was deleted. Fix or remove:",
        ...failures.map(failure => `  ${failure.path}: ${failure.message}`),
      ].join("\n"),
    );
    this.name = "InvalidConfigError";
  }
}

interface ConfigFileCandidate {
  path: string;
  /** A file named explicitly (GHOULS_CONFIG) must exist; the others are optional */
  required: boolean;
}

function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Load configuration from a JSON file with Zod validation.
 * Returns undefined only when an optional file does not exist.
 */
function loadConfigFile({ path, required }: ConfigFileCandidate): GhoulsConfig | undefined {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    if (!required && isMissingFileError(error)) {
      return undefined;
    }
    throw new ConfigLoadError(
      `Could not read file: ${error instanceof Error ? error.message : String(error)}`,
      path,
      error instanceof Error ? error : undefined,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content);
  } catch (jsonError) {
    throw new ConfigLoadError(
      `Invalid JSON: ${jsonError instanceof Error ? jsonError.message : String(jsonError)}`,
      path,
      jsonError instanceof Error ? jsonError : undefined,
    );
  }

  const validationResult = GhoulsConfig.safeParse(parsedJson);
  if (!validationResult.success) {
    const errors = formatZodErrors(validationResult.error);
    throw new ConfigLoadError(
      `Configuration validation failed:\n${errors.map(e => `    - ${e}`).join("\n")}`,
      path,
      undefined,
      errors,
    );
  }

  return validationResult.data;
}

/**
 * Find configuration files in order of precedence
 */
function findConfigFiles(): ConfigFileCandidate[] {
  const candidates: ConfigFileCandidate[] = [];

  // 1. Environment variable
  if (process.env.GHOULS_CONFIG) {
    candidates.push({ path: resolve(process.env.GHOULS_CONFIG), required: true });
  }

  // 2. Repository-level config, relative to the repository root
  const repoRoot = getRepositoryRoot();
  if (repoRoot) {
    for (const fileName of CONFIG_FILE_NAMES) {
      candidates.push({ path: join(repoRoot, fileName), required: false });
    }
  }

  // 3. User-level config
  candidates.push({ path: join(homedir(), ".config", "ghouls", "config.json"), required: false });

  return candidates;
}

/**
 * Load all available configuration files and merge them (first found takes precedence).
 * Throws InvalidConfigError, naming every failing file, if any file exists but cannot be used.
 */
export function loadConfig(): GhoulsConfig {
  const loadedConfigs: GhoulsConfig[] = [];
  const failures: ConfigLoadError[] = [];

  for (const candidate of findConfigFiles()) {
    try {
      const config = loadConfigFile(candidate);
      if (config) {
        loadedConfigs.push(config);
      }
    } catch (error) {
      failures.push(
        error instanceof ConfigLoadError
          ? error
          : new ConfigLoadError(`Unexpected error loading config: ${String(error)}`, candidate.path),
      );
    }
  }

  if (failures.length > 0) {
    throw new InvalidConfigError(failures);
  }

  return mergeConfigs(...loadedConfigs);
}
