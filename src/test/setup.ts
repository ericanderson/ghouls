import { devNull } from "node:os";
import { expect } from "vitest";

// Global test setup and utilities

// Tests that run real git must not depend on the developer's own git config: a global fetch.prune=true or
// core.logAllRefUpdates=false would change what they check. Tests pass the identity they need with -c.
process.env.GIT_CONFIG_GLOBAL = devNull;
process.env.GIT_CONFIG_NOSYSTEM = "1";

/**
 * Helper to create a mock execa result with default values
 */
export function createMockExecaResult(
  overrides: Partial<{
    stdout: string;
    stderr: string;
    exitCode: number;
    failed: boolean;
    timedOut: boolean;
    command: string;
    killed: boolean;
  }>,
) {
  return {
    stdout: "",
    stderr: "",
    exitCode: 0,
    command: overrides.command || "mock-command",
    escapedCommand: overrides.command || "mock-command",
    failed: false,
    timedOut: false,
    isCanceled: false,
    killed: false,
    ...overrides,
  } as any;
}

/**
 * Common test assertions for GitHub CLI timeouts
 */
export function expectGhCliTimeout(mockFn: any, timeout: number) {
  expect(mockFn).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    expect.objectContaining({
      timeout,
      reject: false,
    }),
  );
}

/**
 * Common test assertions for Git command timeouts
 */
export function expectGitTimeout(mockFn: any, timeout: number) {
  expect(mockFn).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    expect.objectContaining({
      timeout,
      reject: false,
    }),
  );
}
