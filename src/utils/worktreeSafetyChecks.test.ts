import { describe, expect, it, vi } from "vitest";
import type { PullRequest } from "../OctokitPlus.js";
import type { WorktreeEntry } from "./worktreeOperations.js";
import {
  evaluateWorktree,
  IDLE_HOURS,
  isInsideDirectory,
  type LocalChanges,
  type WorktreeFacts,
} from "./worktreeSafetyChecks.js";

const HEAD = "a".repeat(40);
const NOW = Date.UTC(2026, 11, 1);

const entry = (overrides: Partial<WorktreeEntry> = {}): WorktreeEntry => ({
  path: "/repo/.worktrees/feature",
  realPath: "/repo/.worktrees/feature",
  head: HEAD,
  branch: "feature",
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  isMain: false,
  ...overrides,
});

const pr = (overrides: Partial<PullRequest> = {}): PullRequest =>
  ({
    number: 12,
    state: "closed",
    head: { ref: "feature", sha: HEAD, label: "owner:feature", repo: null },
    merged_at: "2026-11-01T00:00:00Z",
    ...overrides,
  }) as PullRequest;

/** Facts for a worktree that passes every check by being an ancestor of the default branch */
const facts = (overrides: Partial<WorktreeFacts> = {}): WorktreeFacts => ({
  isOnFirstParentLine: vi.fn(() => false),
  isAncestorOfDefaultBranch: vi.fn(() => true),
  newestPullRequest: vi.fn(() => undefined),
  readLocalChanges: vi.fn((): LocalChanges => ({ kind: "clean" })),
  processesUsing: vi.fn(() => []),
  hasCommitsOnlyInHeadHistory: vi.fn(() => false),
  scanTree: vi.fn(() => undefined),
  ...overrides,
});

const options = { now: NOW, currentDirectory: "/repo", worktreeRealPaths: ["/repo", "/repo/.worktrees/feature"] };

describe("evaluateWorktree", () => {
  describe("removes", () => {
    it("a worktree whose HEAD is an ancestor of the default branch", () => {
      expect(evaluateWorktree(entry(), facts(), options)).toEqual({ action: "remove", pr: undefined });
    });

    it("a merged worktree whose only changes are deleted tracked files, restoring them first", () => {
      const f = facts({ readLocalChanges: () => ({ kind: "deleted-only", paths: ["a.txt", "dir/b.txt"] }) });
      expect(evaluateWorktree(entry(), f, options)).toEqual({
        action: "remove",
        pr: undefined,
        restore: ["a.txt", "dir/b.txt"],
      });
    });

    it("a squash- or rebase-merged worktree whose HEAD is the merged PR's head", () => {
      const merged = pr();
      const verdict = evaluateWorktree(
        entry(),
        facts({ isAncestorOfDefaultBranch: () => false, newestPullRequest: () => merged }),
        options,
      );
      expect(verdict).toEqual({ action: "remove", pr: merged });
    });

    it("a detached worktree that is an ancestor of the default branch", () => {
      const lookup = vi.fn();
      const verdict = evaluateWorktree(
        entry({ branch: undefined, detached: true }),
        facts({ newestPullRequest: lookup }),
        options,
      );
      expect(verdict.action).toBe("remove");
      expect(lookup).not.toHaveBeenCalled();
    });

    it("an ancestor of the default branch even when its newest PR is still open", () => {
      const open = pr({ state: "open", merged_at: null });
      const verdict = evaluateWorktree(entry(), facts({ newestPullRequest: () => open }), options);
      expect(verdict).toEqual({ action: "remove", pr: open });
    });
  });

  describe("keeps", () => {
    const keepReason = (e: WorktreeEntry, f: WorktreeFacts, o = options) => {
      const verdict = evaluateWorktree(e, f, o);
      expect(verdict.action).toBe("keep");
      return verdict.action === "keep" ? verdict.reason : undefined;
    };

    it("the main worktree, without looking anything up", () => {
      const f = facts();
      expect(keepReason(entry({ isMain: true }), f)).toBe("main worktree");
      expect(f.isAncestorOfDefaultBranch).not.toHaveBeenCalled();
    });

    it("a bare repository", () => {
      expect(keepReason(entry({ bare: true, head: undefined }), facts())).toBe("bare repository");
    });

    it("a locked worktree, with git's lock reason", () => {
      expect(keepReason(entry({ locked: true }), facts())).toBe("locked");
      expect(keepReason(entry({ locked: true, lockedReason: "claude agent" }), facts())).toBe("locked: claude agent");
    });

    it("a locked worktree even if its folder is gone (git does not prune locked entries)", () => {
      expect(keepReason(entry({ locked: true, prunable: true }), facts())).toBe("locked");
    });

    it("the worktree ghouls runs in, or one of its subfolders", () => {
      expect(keepReason(entry(), facts(), { ...options, currentDirectory: "/repo/.worktrees/feature" })).toBe(
        "current directory",
      );
      expect(keepReason(entry(), facts(), { ...options, currentDirectory: "/repo/.worktrees/feature/src" })).toBe(
        "current directory",
      );
    });

    it("a worktree without a HEAD commit", () => {
      expect(keepReason(entry({ head: undefined }), facts())).toBe("no HEAD commit");
    });

    it("a worktree on the default branch's first-parent line, even with a merged PR at the same commit", () => {
      const verdict = evaluateWorktree(
        entry(),
        facts({ isOnFirstParentLine: () => true, newestPullRequest: () => pr() }),
        options,
      );
      expect(verdict).toEqual({ action: "keep", reason: "no commits of its own", pr: pr() });
    });

    it("an unmerged worktree without a PR", () => {
      expect(keepReason(entry(), facts({ isAncestorOfDefaultBranch: () => false }))).toBe("not merged");
    });

    it("an unmerged detached worktree", () => {
      expect(
        keepReason(entry({ branch: undefined, detached: true }), facts({ isAncestorOfDefaultBranch: () => false })),
      ).toBe("not merged");
    });

    it("a worktree whose PR is open", () => {
      const f = facts({
        isAncestorOfDefaultBranch: () => false,
        newestPullRequest: () => pr({ state: "open", merged_at: null }),
      });
      expect(keepReason(entry(), f)).toBe("not merged, PR is open");
    });

    it("a worktree whose PR was closed without merging, even though GitHub set a merge_commit_sha", () => {
      const f = facts({
        isAncestorOfDefaultBranch: () => false,
        newestPullRequest: () => pr({ merged_at: null, merge_commit_sha: "b".repeat(40) }),
      });
      expect(keepReason(entry(), f)).toBe("not merged, PR closed without merging");
    });

    it("a worktree with commits made after its PR merged", () => {
      const f = facts({
        isAncestorOfDefaultBranch: () => false,
        newestPullRequest: () => pr({ head: { ref: "feature", sha: "c".repeat(40), label: "", repo: null } }),
      });
      expect(keepReason(entry(), f)).toBe("commits added after the PR merged");
    });

    it("a worktree with uncommitted changes", () => {
      expect(keepReason(entry(), facts({ readLocalChanges: () => ({ kind: "dirty" }) }))).toBe("uncommitted changes");
    });

    it("a worktree whose only changes are deleted files, if a later check fails", () => {
      const f = facts({
        readLocalChanges: () => ({ kind: "deleted-only", paths: ["a.txt"] }),
        processesUsing: () => [{ pid: 9, command: "zsh", cwd: "/repo/.worktrees/feature" }],
      });
      expect(keepReason(entry(), f)).toBe("in use by zsh (pid 9)");
    });

    it("a worktree a process is using, naming the process", () => {
      const f = facts({ processesUsing: () => [{ pid: 42, command: "zsh", cwd: "/repo/.worktrees/feature" }] });
      expect(keepReason(entry(), f)).toBe("in use by zsh (pid 42)");
    });

    it("asks about processes by real path", () => {
      const processesUsing = vi.fn(() => []);
      evaluateWorktree(
        entry({ path: "/tmp/feature", realPath: "/private/tmp/feature" }),
        facts({ processesUsing }),
        options,
      );
      expect(processesUsing).toHaveBeenCalledWith("/private/tmp/feature");
    });

    it(`a worktree changed in the last ${IDLE_HOURS}h, naming the file`, () => {
      const scanTree = vi.fn(() => ({ kind: "changed" as const, path: "src/index.ts" }));
      expect(keepReason(entry(), facts({ scanTree }))).toBe(`changed in the last ${IDLE_HOURS}h (src/index.ts)`);
      expect(scanTree).toHaveBeenCalledWith("/repo/.worktrees/feature", NOW - IDLE_HOURS * 60 * 60 * 1000);
    });

    it("a worktree with another git repository inside it", () => {
      const scanTree = vi.fn(() => ({ kind: "repository" as const, path: "vendor/lib" }));
      expect(keepReason(entry(), facts({ scanTree }))).toBe("contains a git repository (vendor/lib)");
    });

    it("a worktree with another listed worktree inside it, before any other lookup", () => {
      const f = facts();
      const nestedOptions = {
        ...options,
        worktreeRealPaths: [...options.worktreeRealPaths, "/repo/.worktrees/feature/.claude/worktrees/inner"],
      };
      expect(keepReason(entry(), f, nestedOptions)).toBe(
        "contains worktree /repo/.worktrees/feature/.claude/worktrees/inner",
      );
      expect(f.isAncestorOfDefaultBranch).not.toHaveBeenCalled();
    });

    it("a worktree next to one whose path only shares a prefix is not treated as nesting", () => {
      const siblingOptions = {
        ...options,
        worktreeRealPaths: [...options.worktreeRealPaths, "/repo/.worktrees/feature2"],
      };
      expect(evaluateWorktree(entry(), facts(), siblingOptions).action).toBe("remove");
    });

    it("a detached worktree whose HEAD history holds commits nothing else reaches", () => {
      const hasCommitsOnlyInHeadHistory = vi.fn(() => true);
      expect(keepReason(entry({ branch: undefined, detached: true }), facts({ hasCommitsOnlyInHeadHistory }))).toBe(
        "commits only in its HEAD history (detached HEAD)",
      );
      expect(hasCommitsOnlyInHeadHistory).toHaveBeenCalledWith("/repo/.worktrees/feature");
    });

    it("does not ask about HEAD history for a worktree on a branch", () => {
      const hasCommitsOnlyInHeadHistory = vi.fn(() => true);
      expect(evaluateWorktree(entry(), facts({ hasCommitsOnlyInHeadHistory }), options).action).toBe("remove");
      expect(hasCommitsOnlyInHeadHistory).not.toHaveBeenCalled();
    });

    describe("when a check cannot run", () => {
      const fail = () => {
        throw new Error("boom");
      };

      it.each(
        [
          ["newestPullRequest", "could not look up its pull request: boom"],
          ["isOnFirstParentLine", "could not check for commits of its own: boom"],
          ["isAncestorOfDefaultBranch", "could not check whether it is merged: boom"],
          ["readLocalChanges", "could not read git status: boom"],
          ["processesUsing", "could not check for processes using it: boom"],
          ["scanTree", "could not check for recent changes: boom"],
        ] as const,
      )("%s", (fact, reason) => {
        expect(keepReason(entry(), facts({ [fact]: fail }))).toBe(reason);
      });

      it("hasCommitsOnlyInHeadHistory", () => {
        expect(
          keepReason(entry({ branch: undefined, detached: true }), facts({ hasCommitsOnlyInHeadHistory: fail })),
        ).toBe("could not check its HEAD history: boom");
      });
    });
  });

  it("marks a worktree whose folder is gone for pruning", () => {
    expect(evaluateWorktree(entry({ prunable: true }), facts(), options)).toEqual({ action: "prune" });
  });

  it("stops at the first failing check, so the slow ones don't run", () => {
    const f = facts({ isAncestorOfDefaultBranch: () => false });
    evaluateWorktree(entry(), f, options);
    expect(f.readLocalChanges).not.toHaveBeenCalled();
    expect(f.processesUsing).not.toHaveBeenCalled();
    expect(f.scanTree).not.toHaveBeenCalled();
  });
});

describe("isInsideDirectory", () => {
  it("matches the directory itself and paths inside it", () => {
    expect(isInsideDirectory("/a/b", "/a/b")).toBe(true);
    expect(isInsideDirectory("/a/b/c", "/a/b")).toBe(true);
    expect(isInsideDirectory("/a/b/c", "/a/b/")).toBe(true);
  });

  it("does not match a sibling that shares a prefix", () => {
    expect(isInsideDirectory("/a/bc", "/a/b")).toBe(false);
    expect(isInsideDirectory("/a", "/a/b")).toBe(false);
  });
});
