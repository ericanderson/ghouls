import { describe, expect, it, vi } from "vitest";
import { convert404, OctokitPlus } from "./OctokitPlus.js";

// Shape of Octokit's RequestError since v22: name "HttpError" and a numeric `status`, no `code`
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { name: "HttpError", status });

const prRef = {
  label: "owner:feature",
  ref: "feature",
  sha: "abc",
  repo: { name: "repo", owner: { login: "owner" }, fork: false },
};

describe("convert404", () => {
  it("turns an Octokit 404 into undefined", () => {
    expect(convert404(httpError(404))).toBeUndefined();
  });

  it("rethrows other HTTP errors", () => {
    expect(() => convert404(httpError(500))).toThrow("HTTP 500");
  });

  it("rethrows non-HTTP errors", () => {
    expect(() => convert404(new Error("boom"))).toThrow("boom");
  });
});

describe("OctokitPlus.getReference", () => {
  it("returns undefined when the branch no longer exists", async () => {
    const octokit = { rest: { git: { getRef: vi.fn().mockRejectedValue(httpError(404)) } } } as any;

    await expect(new OctokitPlus(octokit).getReference(prRef)).resolves.toBeUndefined();
  });

  it("returns the reference when it exists", async () => {
    const data = { ref: "refs/heads/feature", url: "u", object: { sha: "abc", type: "commit", url: "u" } };
    const octokit = { rest: { git: { getRef: vi.fn().mockResolvedValue({ data }) } } } as any;

    await expect(new OctokitPlus(octokit).getReference(prRef)).resolves.toEqual(data);
  });
});

describe("OctokitPlus.getDefaultBranch", () => {
  it("returns the repository's default branch", async () => {
    const get = vi.fn().mockResolvedValue({ data: { default_branch: "trunk" } });
    const octokit = { rest: { repos: { get } } } as any;

    await expect(new OctokitPlus(octokit).getDefaultBranch("owner", "repo")).resolves.toBe("trunk");
    expect(get).toHaveBeenCalledWith({ owner: "owner", repo: "repo" });
  });

  it("throws when GitHub does not report a default branch", async () => {
    const octokit = { rest: { repos: { get: vi.fn().mockResolvedValue({ data: {} }) } } } as any;

    await expect(new OctokitPlus(octokit).getDefaultBranch("owner", "repo")).rejects.toThrow(
      "GitHub did not report a default branch for owner/repo",
    );
  });

  it("propagates API errors instead of carrying on without the default branch", async () => {
    const octokit = { rest: { repos: { get: vi.fn().mockRejectedValue(httpError(404)) } } } as any;

    await expect(new OctokitPlus(octokit).getDefaultBranch("owner", "repo")).rejects.toThrow("HTTP 404");
  });
});
