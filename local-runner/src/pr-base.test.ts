import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import {
  baseBranchName,
  baseBranchPromptSection,
  fetchPrBaseRefName,
  syncJobBase,
  type BaseGhFn,
} from "./pr-base.js";
import { changedPathsVsBase } from "./scoped-ci/paths.js";
import { listChangedMarkdownPaths } from "./doc-checks.js";
import { recordReviewRound } from "./round-history.js";
import { normalizeStartJobArgs } from "./settings-validation.js";
import type { JobRecord } from "./types.js";

const exec = promisify(execFile);

async function g(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args]);
  return stdout.trim();
}

async function commitFile(cwd: string, name: string): Promise<void> {
  await writeFile(path.join(cwd, name), `${name}\n`, "utf8");
  await g(cwd, "add", name);
  await g(cwd, "commit", "-q", "-m", `add ${name}`);
}

/**
 * origin: main (README) ← develop (+3 develop-only files) ← feature (+1 file).
 * Returns a clone checked out on `feature` with only origin/main fetched initially.
 */
async function repoWithDevelopBase(): Promise<{ clone: string; origin: string }> {
  const origin = await mkdtemp(path.join(os.tmpdir(), "pr-base-origin-"));
  const seed = await mkdtemp(path.join(os.tmpdir(), "pr-base-seed-"));
  await exec("git", ["init", "-q", "--bare", "-b", "main", origin]);
  await exec("git", ["init", "-q", "-b", "main", seed]);
  await g(seed, "config", "user.email", "t@example.com");
  await g(seed, "config", "user.name", "t");
  await commitFile(seed, "README.md");
  await g(seed, "remote", "add", "origin", origin);
  await g(seed, "push", "-q", "origin", "main");
  await g(seed, "checkout", "-q", "-b", "develop");
  for (const f of ["dev-a.ts", "dev-b.ts", "dev-notes.md"]) await commitFile(seed, f);
  await g(seed, "push", "-q", "origin", "develop");
  await g(seed, "checkout", "-q", "-b", "feature");
  await commitFile(seed, "feature.md");
  await g(seed, "push", "-q", "origin", "feature");

  const clone = await mkdtemp(path.join(os.tmpdir(), "pr-base-clone-"));
  await exec("git", ["clone", "-q", "--single-branch", "--branch", "feature", origin, clone]);
  await g(clone, "fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
  return { clone, origin };
}

function prJob(over: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "job-279",
    input: { repoPath: "/r", branch: "feature", promptFile: "" },
    dryRun: false,
    prNumber: 42,
    prUrl: "https://github.com/acme/app/pull/42",
    repoSlug: "acme/app",
    baseRef: "origin/main",
    baseSha: "",
    effectiveSnapshot: { baseRef: "origin/main" },
    reviewRound: 1,
    ...over,
  } as unknown as JobRecord;
}

function ghBase(...bases: string[]): BaseGhFn & { calls: string[][] } {
  let i = 0;
  const calls: string[][] = [];
  const fn = (async (_cwd: string, args: string[]) => {
    calls.push(args);
    const ref = bases[Math.min(i++, bases.length - 1)];
    return { code: 0, stdout: JSON.stringify({ number: 42, base: { ref } }), stderr: "" };
  }) as BaseGhFn & { calls: string[][] };
  fn.calls = calls;
  return fn;
}

describe("baseBranchName (#279)", () => {
  it("normalizes refs and rejects unsafe names", () => {
    assert.equal(baseBranchName("origin/develop"), "develop");
    assert.equal(baseBranchName("refs/heads/release/1.2"), "release/1.2");
    assert.equal(baseBranchName("refs/remotes/origin/develop"), "develop");
    assert.equal(baseBranchName("auto"), null);
    assert.equal(baseBranchName("-x"), null);
    assert.equal(baseBranchName("a..b"), null);
    assert.equal(baseBranchName("a b"), null);
  });
});

describe("fetchPrBaseRefName (#279)", () => {
  it("reads base.ref from the PR via REST with the PR's repo", async () => {
    const gh = ghBase("develop");
    assert.equal(await fetchPrBaseRefName("/tmp", prJob(), gh), "develop");
    assert.ok(gh.calls[0]?.some((a) => a.includes("repos/acme/app/pulls/42")));
  });
  it("returns null with no PR", async () => {
    assert.equal(await fetchPrBaseRefName("/tmp", prJob({ prNumber: null }), ghBase("x")), null);
  });
});

describe("syncJobBase with a non-main base (#279)", () => {
  it("fetches origin/develop and scopes diffs/file lists to the PR, not main", async () => {
    const { clone } = await repoWithDevelopBase();
    // Against main the branch carries develop's files too (the 241-vs-11 bug).
    const vsMain = await changedPathsVsBase(clone, "origin/main");
    assert.deepEqual(vsMain.sort(), ["dev-a.ts", "dev-b.ts", "dev-notes.md", "feature.md"]);

    const job = prJob();
    const synced = await syncJobBase(job, clone, { ghFn: ghBase("develop") });
    assert.equal(synced?.branch, "develop");
    assert.equal(synced?.source, "pr");
    assert.equal(synced?.fetched, true);
    assert.equal(synced?.previous, null);
    assert.equal(job.prBaseRefName, "develop");
    assert.equal(job.baseRef, "origin/develop");
    assert.equal(job.effectiveSnapshot?.baseRef, "origin/develop");
    assert.equal(job.baseSha, await g(clone, "rev-parse", "origin/develop"));

    assert.deepEqual(await changedPathsVsBase(clone, job.baseRef!), ["feature.md"]);
    assert.deepEqual(await listChangedMarkdownPaths(clone, job.baseRef), ["feature.md"]);

    // Round 1 file list starts at the base tip: merge-base diff, not develop..main noise.
    const head = await g(clone, "rev-parse", "HEAD");
    const summary = await recordReviewRound(job, {
      verdict: "CHANGES",
      reviewerText: "VERDICT: CHANGES",
      cwd: clone,
      headSha: head,
    });
    assert.deepEqual(summary.filesChanged, ["feature.md"]);
  });

  it("picks up a base retargeted on GitHub mid-job", async () => {
    const { clone } = await repoWithDevelopBase();
    const job = prJob();
    const gh = ghBase("develop", "main");
    await syncJobBase(job, clone, { ghFn: gh });
    assert.equal(job.baseRef, "origin/develop");
    const second = await syncJobBase(job, clone, { ghFn: gh });
    assert.equal(second?.branch, "main");
    assert.equal(second?.previous, "develop");
    assert.equal(job.prBaseRefName, "main");
    assert.equal(job.baseRef, "origin/main");
    assert.equal(job.effectiveSnapshot?.baseRef, "origin/main");
  });

  it("uses input.base when no PR exists yet", async () => {
    const { clone } = await repoWithDevelopBase();
    const job = prJob({
      prNumber: null,
      prUrl: null,
      input: { repoPath: "/r", branch: "feature", promptFile: "", base: "develop" },
    });
    const gh = ghBase("main");
    const synced = await syncJobBase(job, clone, { ghFn: gh });
    assert.equal(gh.calls.length, 0);
    assert.equal(synced?.source, "input");
    assert.equal(job.baseRef, "origin/develop");
    assert.deepEqual(await changedPathsVsBase(clone, job.baseRef!), ["feature.md"]);
  });

  it("keeps the last known base when GitHub is unreachable", async () => {
    const { clone } = await repoWithDevelopBase();
    const job = prJob({ prBaseRefName: "develop" });
    const down: BaseGhFn = async () => ({ code: 1, stdout: "", stderr: "HTTP 502" });
    const synced = await syncJobBase(job, clone, { ghFn: down });
    assert.equal(synced?.source, "job");
    assert.equal(job.baseRef, "origin/develop");
  });

  it("returns null (default base) with no PR and no explicit base", async () => {
    const job = prJob({ prNumber: null, prUrl: null });
    assert.equal(await syncJobBase(job, "/nonexistent", { ghFn: ghBase("x") }), null);
    assert.equal(job.baseRef, "origin/main");
  });
});

describe("base prompt + start_job base (#279)", () => {
  it("pins the reviewer to the PR base", () => {
    const s = baseBranchPromptSection("develop", "reviewing");
    assert.match(s, /git diff origin\/develop\.\.\.HEAD/);
    assert.match(s, /Do not diff against `main`/);
    assert.match(baseBranchPromptSection("develop", "fixing"), /git merge origin\/develop/);
  });
  it("accepts and normalizes base on start_job; rejects junk", () => {
    const args = normalizeStartJobArgs({ branch: "f", promptFile: "p.md", base: "origin/develop" });
    assert.equal(args.base, "develop");
    assert.throws(() => normalizeStartJobArgs({ branch: "f", promptFile: "p.md", base: "-rf" }));
  });
});
