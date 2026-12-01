import { readFileSync } from "fs";
import { homedir } from "os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GhoulsConfig } from "../config/GhoulsConfig.js";
import { ConfigLoadError, InvalidConfigError, loadConfig } from "./configLoader.js";
import { getRepositoryRoot } from "./localGitOperations.js";

// Mock filesystem operations and git
vi.mock("fs");
vi.mock("os");
vi.mock("../../src/utils/localGitOperations.js");

const mockedReadFileSync = vi.mocked(readFileSync);
const mockedHomedir = vi.mocked(homedir);
const mockedGetRepositoryRoot = vi.mocked(getRepositoryRoot);

const ENV_CONFIG = "/custom/config.json";
const REPO_CONFIG = "/repo/root/.config/ghouls.json";
const USER_CONFIG = "/home/user/.config/ghouls/config.json";

const errnoError = (code: string, message: string) => Object.assign(new Error(message), { code });

/** Files that exist: a string is the file's content, an Error is thrown when reading it. Everything else is ENOENT. */
const givenFiles = (files: Record<string, string | Error>) => {
  mockedReadFileSync.mockImplementation(
    ((path: string) => {
      const file = files[path];
      if (file === undefined) {
        throw errnoError("ENOENT", `ENOENT: no such file or directory, open '${path}'`);
      }
      if (file instanceof Error) {
        throw file;
      }
      return file;
    }) as any,
  );
};

const loadConfigError = (): InvalidConfigError => {
  try {
    loadConfig();
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidConfigError);
    return error as InvalidConfigError;
  }
  return expect.fail("Expected loadConfig to throw InvalidConfigError");
};

describe("configLoader", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.GHOULS_CONFIG;
    mockedHomedir.mockReturnValue("/home/user");
    mockedGetRepositoryRoot.mockReturnValue("/repo/root");
    givenFiles({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.GHOULS_CONFIG;
  });

  describe("loadConfig", () => {
    it("should return empty config when no config files exist", () => {
      expect(loadConfig()).toEqual({});
    });

    it("should load config from environment variable", () => {
      process.env.GHOULS_CONFIG = ENV_CONFIG;
      const mockConfig: GhoulsConfig = { protectedBranches: ["main", "custom"] };
      givenFiles({ [ENV_CONFIG]: JSON.stringify(mockConfig) });

      expect(loadConfig()).toEqual(mockConfig);
    });

    it("should load config from the git repository root reported by git", () => {
      const mockConfig: GhoulsConfig = { protectedBranches: ["main", "develop"] };
      givenFiles({ [REPO_CONFIG]: JSON.stringify(mockConfig) });

      expect(loadConfig()).toEqual(mockConfig);
      expect(mockedGetRepositoryRoot).toHaveBeenCalled();
    });

    it("should skip the repository config outside a git repository", () => {
      mockedGetRepositoryRoot.mockReturnValue(null);
      givenFiles({ [USER_CONFIG]: JSON.stringify({ protectedBranches: ["user-branch"] }) });

      expect(loadConfig()).toEqual({ protectedBranches: ["user-branch"] });
      expect(mockedReadFileSync).not.toHaveBeenCalledWith(REPO_CONFIG, "utf8");
    });

    it("should stop when the repository root cannot be determined", () => {
      mockedGetRepositoryRoot.mockImplementation(() => {
        throw new Error("Failed to determine the git repository root: fatal: detected dubious ownership");
      });

      expect(() => loadConfig()).toThrow("dubious ownership");
    });

    it("should load config from user home directory", () => {
      const mockConfig: GhoulsConfig = { protectedBranches: ["mine"] };
      givenFiles({ [USER_CONFIG]: JSON.stringify(mockConfig) });

      expect(loadConfig()).toEqual(mockConfig);
    });

    it("should merge multiple config files with precedence", () => {
      process.env.GHOULS_CONFIG = ENV_CONFIG;
      givenFiles({
        [ENV_CONFIG]: JSON.stringify({ protectedBranches: ["main", "env-branch"] }),
        [REPO_CONFIG]: JSON.stringify({ protectedBranches: ["main", "repo-branch"] }),
        [USER_CONFIG]: JSON.stringify({ protectedBranches: ["main", "user-branch"] }),
      });

      // Environment config takes precedence
      expect(loadConfig()).toEqual({ protectedBranches: ["main", "env-branch"] });
    });

    it("should prefer the repository config over the user config", () => {
      givenFiles({
        [REPO_CONFIG]: JSON.stringify({ protectedBranches: ["repo-branch"] }),
        [USER_CONFIG]: JSON.stringify({ protectedBranches: ["user-branch"] }),
      });

      expect(loadConfig()).toEqual({ protectedBranches: ["repo-branch"] });
    });

    it("should handle empty configs", () => {
      givenFiles({ [REPO_CONFIG]: "{}" });

      expect(loadConfig()).toEqual({});
    });
  });

  describe("loadConfig fails closed", () => {
    it("should throw for invalid JSON, naming the file", () => {
      givenFiles({ [REPO_CONFIG]: "invalid json {" });

      const error = loadConfigError();
      expect(error.message).toContain(REPO_CONFIG);
      expect(error.message).toContain("Invalid JSON");
      expect(error.failures).toHaveLength(1);
      expect(error.failures[0]).toBeInstanceOf(ConfigLoadError);
      expect(error.failures[0].path).toBe(REPO_CONFIG);
    });

    it("should throw for config validation failures, listing each problem", () => {
      givenFiles({ [REPO_CONFIG]: JSON.stringify({ protectedBranches: ["", "valid"] }) });

      const error = loadConfigError();
      expect(error.message).toContain(REPO_CONFIG);
      expect(error.message).toContain("Configuration validation failed");
      expect(error.message).toContain("protectedBranches.0: Branch name cannot be empty");
      expect(error.failures[0].validationErrors).toEqual(["protectedBranches.0: Branch name cannot be empty"]);
    });

    it("should throw for the wrong type", () => {
      givenFiles({ [REPO_CONFIG]: JSON.stringify({ protectedBranches: "invalid-type" }) });

      expect(loadConfigError().message).toContain("protectedBranches");
    });

    it("should throw for an unknown or misspelled key", () => {
      givenFiles({ [REPO_CONFIG]: JSON.stringify({ protectedBranch: ["main"] }) });

      const error = loadConfigError();
      expect(error.message).toContain(REPO_CONFIG);
      expect(error.message).toContain("protectedBranch");
    });

    it("should throw when a file exists but cannot be read", () => {
      givenFiles({ [USER_CONFIG]: errnoError("EACCES", "EACCES: permission denied") });

      const error = loadConfigError();
      expect(error.message).toContain(USER_CONFIG);
      expect(error.message).toContain("permission denied");
    });

    it("should throw when GHOULS_CONFIG names a file that does not exist", () => {
      process.env.GHOULS_CONFIG = ENV_CONFIG;

      const error = loadConfigError();
      expect(error.message).toContain(ENV_CONFIG);
      expect(error.message).toContain("ENOENT");
    });

    it("should not fall back to another config when one file is broken", () => {
      givenFiles({
        [REPO_CONFIG]: "invalid json {",
        [USER_CONFIG]: JSON.stringify({ protectedBranches: ["user-branch"] }),
      });

      expect(() => loadConfig()).toThrow(InvalidConfigError);
    });

    it("should report every failing file, not only the first", () => {
      process.env.GHOULS_CONFIG = ENV_CONFIG;
      givenFiles({
        [ENV_CONFIG]: JSON.stringify({ protectedBranches: ["fine"] }),
        [REPO_CONFIG]: "invalid json {",
        [USER_CONFIG]: JSON.stringify({ unknownKey: true }),
      });

      const error = loadConfigError();
      expect(error.failures.map(failure => failure.path)).toEqual([REPO_CONFIG, USER_CONFIG]);
      expect(error.message).toContain(REPO_CONFIG);
      expect(error.message).toContain(USER_CONFIG);
      expect(error.message).not.toContain(ENV_CONFIG);
    });
  });

  describe("ConfigLoadError", () => {
    it("should create error with message and path", () => {
      const error = new ConfigLoadError("Test message", "/test/path");

      expect(error.message).toBe("Test message");
      expect(error.path).toBe("/test/path");
      expect(error.name).toBe("ConfigLoadError");
      expect(error.cause).toBeUndefined();
    });

    it("should create error with cause", () => {
      const cause = new Error("Original error");
      const error = new ConfigLoadError("Test message", "/test/path", cause);

      expect(error.cause).toBe(cause);
    });

    it("should create error with validation errors", () => {
      const validationErrors = ["Error 1", "Error 2"];
      const error = new ConfigLoadError(
        "Test message",
        "/test/path",
        undefined,
        validationErrors,
      );

      expect(error.validationErrors).toEqual(validationErrors);
      expect(error.message).toBe("Test message");
      expect(error.path).toBe("/test/path");
    });
  });
});
