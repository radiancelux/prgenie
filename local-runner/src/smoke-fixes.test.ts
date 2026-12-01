/** Fixes from the 0.1.11 live smoke test (#286). */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AgentRunner, type AgentDriverRunResult } from "./agent.js";
import { CiWatcher } from "./ci-watcher.js";
import { RunnerEngine, useDetachedJobWorkers } from "./engine.js";
import { countNewPrActivityBy } from "./github.js";
import { MAX_READY_PROMOTE_ATTEMPTS, syncDraftReadyForJob } from "./draft-pr.js";
import {
  createGhAccountBackstop,
  decideGhAccountReconcile,
  ghAuditEnv,
  readGhAuditSince,
  type GhAuthAuditEvent,
} from "./gh-account-audit.js";
import type { GhResult } from "./spawn-cmd.js";
import type { ResolvedGhIdentity } from "./gh-identity.js";
import { JobControl } from "./job-control.js";
import { prepareJobContinue } from "./job-continue.js";
import { currentJobEnv, jobProcessEnv, runWithJobEnv } from "./job-env.js";
import {
  setRepoGhIdentityDepsForTests,
  withJobGhIdentity,
  withRepoGhIdentity,
} from "./job-gh-context.js";
import { markJobSettling } from "./job-settling.js";
import { runJobLoop } from "./job-runner.js";
import { runJobStartPreflight } from "./job-preflight.js";
import { depsInstallCommand, isCommandNotFound, runPrePushCiGate } from "./pre-push-ci-gate.js";
import { resolveReviewVerdict } from "./review-verdict.js";
import { saveSettings, loadSettings } from "./settings.js";
import { createJob, loadJob, saveJob } from "./store.js";
import { budgetCostsFor, suggestBudgetForJob, suggestRaisedBudget } from "./token-budget.js";
import { tryRemoveJobWorktree } from "./worktree-cleanup.js";
import { makeJob, notifyTestConfig, tempDataDir } from "./notify-test-fixtures.js";
import type { PrePushCiCheckResult } from "./scoped-ci/types.js";
import type { JobRecord, TokenUsage } from "./types.js";

const execFileAsync = promisify(execFile);

function u(total: number): TokenUsage {
  return { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total };
}

async function gitInit(dir: string): Promise<void> {
  await execFileAsync("git", ["-C", dir, "init", "-q", "-b", "main"]);
  const c = ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t"];
  await execFileAsync("git", [...c, "add", "-A"]);
  await execFileAsync("git", [...c, "commit", "-q", "-m", "init"]);
}

describe("#286 bug 1: pre-push gate on a fresh worktree", () => {
  it("detects a missing node_modules per lockfile", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lr-286-deps-"));
    assert.equal(depsInstallCommand(dir), null, "no package.json");
    await writeFile(path.join(dir, "package.json"), "{}");
    assert.equal(depsInstallCommand(dir), null, "no lockfile");
    await writeFile(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    assert.deepEqual(depsInstallCommand(dir), {
      cmd: "pnpm",
      args: ["install", "--frozen-lockfile", "--prefer-offline"],
    });
    await mkdir(path.join(dir, "node_modules"));
    assert.equal(depsInstallCommand(dir), null, "already installed");
  });

  it("classifies command-not-found as an environment error", () => {
    const r = (excerpt: string, exitCode = 1) => ({ excerpt, exitCode });
    assert.equal(isCommandNotFound(r("sh: 1: prettier: not found")), true);
    assert.equal(isCommandNotFound(r("bash: eslint: command not found")), true);
    assert.equal(isCommandNotFound(r("", 127)), true);
    assert.equal(
      isCommandNotFound(r('ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL Command "tsx" not found')),
      true,
    );
    assert.equal(isCommandNotFound(r("[warn] docs/a.md\nCode style issues found")), false);
    assert.equal(isCommandNotFound(r("Error: Cannot find module './gone.js'")), false);
  });

  async function gateRepo(): Promise<{ dir: string; dataDir: string; job: JobRecord }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lr-286-gate-"));
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "x", scripts: { "format:check": "prettier --check ." } }),
    );
    await writeFile(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    await writeFile(path.join(dir, "README.md"), "# x\n");
    await gitInit(dir);
    await execFileAsync("git", ["-C", dir, "checkout", "-q", "-b", "feat"]);
    await writeFile(path.join(dir, "README.md"), "# x\n\nmore\n");
    const c = ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t"];
    await execFileAsync("git", [...c, "commit", "-qam", "change"]);
    const dataDir = await tempDataDir();
    const job = await makeJob(dataDir, "gate-job", "building", {
      input: { repoPath: dir, branch: "feat", promptFile: "/p" },
    });
    await saveSettings(dataDir, {
      jobTypes: { prePushCi: { default: { checks: ["format:check"] } } },
    } as never);
    return { dir, dataDir, job };
  }

  const fail = (excerpt: string): PrePushCiCheckResult => ({
    name: "format:check",
    command: "pnpm format:check",
    scope: "README.md",
    exitCode: 1,
    excerpt,
    passed: false,
  });

  it("installs deps before the checks when node_modules is missing", async () => {
    const { dir, dataDir, job } = await gateRepo();
    const calls: string[] = [];
    const res = await runPrePushCiGate({
      cwd: dir,
      baseRef: "main",
      job,
      settings: await loadSettings(dataDir),
      installDeps: async (_cwd, cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        return { code: 0, stdout: "", stderr: "" };
      },
      runChecks: async () => {
        calls.push("checks");
        return [{ ...fail(""), exitCode: 0, passed: true }];
      },
    });
    assert.deepEqual(calls, ["pnpm install --frozen-lockfile --prefer-offline", "checks"]);
    assert.equal(res.ok, true);
    assert.equal(res.environmentError, undefined);
  });

  it("a missing tool or failed install skips the gate instead of failing the job", async () => {
    const { dir, dataDir, job } = await gateRepo();
    const settings = await loadSettings(dataDir);
    const notFound = await runPrePushCiGate({
      cwd: dir,
      baseRef: "main",
      job,
      settings,
      installDeps: async () => ({ code: 0, stdout: "", stderr: "" }),
      runChecks: async () => [fail("sh: 1: prettier: not found")],
    });
    assert.equal(notFound.ok, true);
    assert.equal(notFound.skipped, true);
    assert.match(notFound.environmentError ?? "", /tool was not found/);

    const badInstall = await runPrePushCiGate({
      cwd: dir,
      baseRef: "main",
      job,
      settings,
      installDeps: async () => ({ code: 1, stdout: "", stderr: "ERR_PNPM_OFFLINE" }),
      runChecks: async () => assert.fail("checks must not run after a failed install"),
    });
    assert.equal(badInstall.ok, true);
    assert.match(badInstall.environmentError ?? "", /dependency install failed/);

    const realFailure = await runPrePushCiGate({
      cwd: dir,
      baseRef: "main",
      job,
      settings,
      installDeps: async () => ({ code: 0, stdout: "", stderr: "" }),
      runChecks: async () => [fail("[warn] README.md\nCode style issues found")],
    });
    assert.equal(realFailure.ok, false);
    assert.match(realFailure.error ?? "", /pre-push CI failed: format:check/);
  });
});

describe("#286 bugs 2-3: budget pause label and suggested budget", () => {
  it("suggests used + max(last round, average stage), with a floor", () => {
    // The smoke test: build 15,112 + fix 21,755 spent, no review round yet.
    assert.equal(suggestRaisedBudget(5_000, 36_867, { lastRound: null, avgStage: 18_434 }), 55_301);
    // A review round costlier than the average stage wins.
    assert.equal(
      suggestRaisedBudget(50_000, 67_273, { lastRound: 30_406, avgStage: 22_424 }),
      97_679,
    );
    // Floor: a quarter of what was used, and never below TOKEN_BUDGET_MIN.
    assert.equal(suggestRaisedBudget(1_000, 40_000, { lastRound: 100, avgStage: 100 }), 50_000);
    assert.equal(suggestRaisedBudget(1_000, 1_000), 2_000);
  });

  it("reads the costs from the job", async () => {
    const dataDir = await tempDataDir();
    const job = await makeJob(dataDir, "costs", "budget_exceeded", {
      tokenBudget: 5_000,
      tokenUsage: u(36_867),
      tokensByStage: { build: u(15_112), review: u(0), fix: u(21_755) },
    });
    assert.deepEqual(budgetCostsFor(job), { lastRound: null, avgStage: 18_434 });
    assert.equal(suggestBudgetForJob(job), 55_301);
    job.roundTokens = { "1": { review: u(30_406) } };
    assert.equal(budgetCostsFor(job).lastRound, 30_406);
  });

  /** Dry-run agent that spends 1,200 tokens per stage. */
  class SpendingRunner extends AgentRunner {
    override async run(opts: Parameters<AgentRunner["run"]>[0]): Promise<AgentDriverRunResult> {
      await appendFile(
        opts.logPath,
        `${JSON.stringify({ type: "result", usage: { input_tokens: 1_000, output_tokens: 200 } })}\n`,
      );
      return {
        code: 0,
        output: "done\n\nPROVE: EVIDENCE\n$ pnpm test\n# pass 3\n# fail 0\nall passed\n",
      };
    }
    override kill(): void {}
  }

  it("labels a pause after a continue_job fix pass at round 0 as after fixing", async () => {
    const dataDir = await tempDataDir();
    const repo = await mkdtemp(path.join(os.tmpdir(), "lr-286-label-"));
    await writeFile(path.join(repo, "p.md"), "# p\n");
    await gitInit(repo);
    const config = { ...notifyTestConfig(dataDir), dryRun: true };
    await saveSettings(dataDir, {
      watchdog: { inactivityMs: 300_000, stageCapMs: 300_000, recoveryAttempts: 0 },
    });
    const job = await createJob(
      dataDir,
      {
        repoPath: repo,
        branch: "feat/label",
        promptFile: path.join(repo, "p.md"),
        maxRounds: 2,
        dryRun: true,
        tokenBudget: 1_000,
      },
      { model: "composer-2.5", dryRun: true, config },
    );
    job.prUrl = "https://github.com/example/repo/pull/7";
    job.prNumber = 7;
    job.worktreePath = repo;
    job.stage = "fixing"; // what continue_job sets for a failed job that has a PR
    await runJobLoop(config, job, JobControl.fromPersisted(job), {
      agentRunner: new SpendingRunner(),
      ghIdentity: async () => ({ kind: "none" }),
    });
    assert.equal(job.stage, "budget_exceeded");
    assert.equal(job.reviewRound, 0);
    assert.equal(job.budgetPause!.after, "fixing");
    assert.equal(job.budgetPause!.resumeStage, "reviewing");
  });
});

describe("#286 bug 4: local-mode verdict log", () => {
  it("does not claim the PR was checked", async () => {
    const lines: string[] = [];
    const out = JSON.stringify({ type: "result", result: "Fine.\n\nVERDICT: APPROVE" });
    await resolveReviewVerdict({
      githubVerdict: null,
      reviewOutput: out,
      outputFormat: "stream-json",
      localReview: true,
      log: (l) => void lines.push(l),
    });
    assert.deepEqual(lines, [
      "[runner] Local review mode: VERDICT: APPROVE from the reviewer's final message (not posted to the PR).",
    ]);
    lines.length = 0;
    await resolveReviewVerdict({
      githubVerdict: null,
      reviewOutput: out,
      outputFormat: "stream-json",
      log: (l) => void lines.push(l),
    });
    assert.match(lines[0]!, /No VERDICT on the PR this round/);
  });
});

describe("#286 bug 5: postedToPr counts only the job's account", () => {
  const at = "2026-12-01T00:00:00Z";
  const comments = [
    { id: 10, body: "old", created_at: at, user: { login: "radiancelux" } },
    {
      id: 11,
      body: "Deploying…",
      created_at: at,
      user: { login: "cloudflare-workers-and-pages[bot]" },
    },
  ];
  it("ignores bot comments, counts the job's own comments and reviews", () => {
    assert.equal(countNewPrActivityBy(comments, [], "radiancelux", 10, 0), 0);
    const mine = [
      ...comments,
      { id: 12, body: "VERDICT", created_at: at, user: { login: "RadianceLux" } },
    ];
    assert.equal(countNewPrActivityBy(mine, [], "radiancelux", 10, 0), 1);
    const reviews = [
      { id: 5, body: "lgtm", submitted_at: at, user: { login: "someone-else" } },
      { id: 6, body: "VERDICT", submitted_at: at, user: { login: "radiancelux" } },
    ];
    assert.equal(countNewPrActivityBy(comments, reviews, "radiancelux", 11, 4), 1);
  });
  it("an unknown login counts every author (old behavior)", () => {
    assert.equal(countNewPrActivityBy(comments, [], null, 10, 0), 1);
  });
});

describe("#286 bug 6: stdio MCP jobs and ownerless jobs", () => {
  it("stdio mcp uses detached workers; inline stays available", () => {
    assert.equal(useDetachedJobWorkers({ PRGENIE_RUNNER_ROLE: "mcp" }), true);
    assert.equal(useDetachedJobWorkers({ PRGENIE_RUNNER_ROLE: "serve" }), true);
    assert.equal(useDetachedJobWorkers({}), false);
    assert.equal(
      useDetachedJobWorkers({ PRGENIE_RUNNER_ROLE: "mcp", PRGENIE_RUNNER_INLINE_JOBS: "1" }),
      false,
    );
  });

  it("the sweep marks ownerless active jobs interrupted and leaves owned ones alone", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    const orphan = await makeJob(dataDir, "orphan-1", "building", { reviewRound: 0 });
    const owned = await makeJob(dataDir, "owned-1", "reviewing", { reviewRound: 1 });
    const done = await makeJob(dataDir, "done-1", "approved");
    for (const j of [orphan, owned, done]) await saveJob(dataDir, j);
    // An inline engine in a live process (this one) still owns owned-1.
    await markJobSettling(dataDir, owned.id);
    const engine = new RunnerEngine(config, {
      watchCi: false,
      notify: false,
      ownerlessSweep: false,
    });

    // Inside the grace period nothing changes (a worker may be about to claim).
    const early = await engine.sweepOwnerlessJobs(Date.now());
    assert.deepEqual(early, { adopted: [], interrupted: [] });

    const later = await engine.sweepOwnerlessJobs(Date.now() + 5 * 60_000);
    assert.deepEqual(later, { adopted: [], interrupted: ["orphan-1"] });
    const o = await loadJob(dataDir, "orphan-1");
    assert.equal(o!.stage, "interrupted");
    assert.match(o!.error ?? "", /worker_missing: no live worker or owning runner process/);
    assert.equal((await loadJob(dataDir, "owned-1"))!.stage, "reviewing");
    assert.equal((await loadJob(dataDir, "done-1"))!.stage, "approved");
  });
});

describe("#286 bug 7: continue_job echoes tokenBudget", () => {
  it("returns the new and prior budget", async () => {
    const dataDir = await tempDataDir();
    const config = { ...notifyTestConfig(dataDir), dryRun: true };
    const job = await makeJob(dataDir, "echo-1", "budget_exceeded", {
      dryRun: true,
      reviewRound: 0,
      maxRounds: 2,
      tokenBudget: 5_000,
      tokenUsage: u(36_867),
      budgetPause: {
        at: new Date().toISOString(),
        budget: 5_000,
        used: 36_867,
        after: "fixing",
        resumeStage: "reviewing",
      } as never,
      input: { repoPath: "", branch: "feat/echo", promptFile: "/p" },
    });
    await saveJob(dataDir, job);
    const engine = new RunnerEngine(config, {
      watchCi: false,
      notify: false,
      ownerlessSweep: false,
    });
    // Keep the resumed job from running: we only check the response shape.
    (engine as unknown as { schedule: (id: string) => void }).schedule = () => undefined;
    const res = await engine.continueJob({ id: job.id, tokenBudget: 250_000 });
    assert.equal(res.tokenBudget, 250_000);
    assert.equal(res.priorTokenBudget, 5_000);
    assert.equal(res.stage, "reviewing");
  });
});

describe("#286 bug 8: gh calls outside the job loop use the job's account", () => {
  afterEach(() => setRepoGhIdentityDepsForTests(null));

  function fakeResolver(account: string, calls: string[]) {
    return async (ownerRepo: string): Promise<ResolvedGhIdentity> => {
      calls.push(ownerRepo);
      return {
        ok: true,
        account,
        token: `tok-${account}`,
        source: "auto",
        readOnly: false,
        tried: [],
      };
    };
  }

  it("runs as the resolved account, caches it, and never writes hosts.yml", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    const job = await makeJob(dataDir, "id-1", "approved", { dryRun: false });
    const calls: string[] = [];
    const deps = { resolve: fakeResolver("radiancelux", calls), ownerRepo: async () => "o/r" };
    const seen = await withJobGhIdentity(
      config,
      job,
      async () => ({
        account: currentJobEnv()?.ghAccount,
        token: jobProcessEnv().GH_TOKEN,
        dir: jobProcessEnv().GH_CONFIG_DIR,
      }),
      deps,
    );
    assert.equal(seen.account, "radiancelux");
    assert.equal(seen.token, "tok-radiancelux");
    assert.equal(seen.dir, path.join(dataDir, "gh-config", "_runner"));
    assert.equal(existsSync(path.join(seen.dir!, "hosts.yml")), false);
    await withJobGhIdentity(config, job, async () => undefined, deps);
    assert.deepEqual(calls, ["o/r"], "resolved once, then cached");
  });

  it("respects PRGENIE_RUNNER_GH_IDENTITY=off, dry runs, an outer job context and failures", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    const calls: string[] = [];
    const deps = { resolve: fakeResolver("radiancelux", calls), ownerRepo: async () => "o/r" };
    const job = await makeJob(dataDir, "id-2", "approved", { dryRun: false });
    const prev = process.env.PRGENIE_RUNNER_GH_IDENTITY;
    process.env.PRGENIE_RUNNER_GH_IDENTITY = "off";
    try {
      assert.equal(
        await withJobGhIdentity(config, job, async () => currentJobEnv(), deps),
        undefined,
      );
    } finally {
      if (prev === undefined) delete process.env.PRGENIE_RUNNER_GH_IDENTITY;
      else process.env.PRGENIE_RUNNER_GH_IDENTITY = prev;
    }
    const dry = { ...job, dryRun: true };
    assert.equal(
      await withJobGhIdentity(config, dry, async () => currentJobEnv(), deps),
      undefined,
    );
    const outer = await runWithJobEnv({ env: {}, ghAccount: "outer" }, () =>
      withJobGhIdentity(config, job, async () => currentJobEnv()?.ghAccount, deps),
    );
    assert.equal(outer, "outer");
    assert.deepEqual(calls, []);
    const failing = {
      resolve: async (): Promise<ResolvedGhIdentity> => ({
        ok: false,
        error: "no access",
        tried: [],
      }),
    };
    assert.equal(
      await withRepoGhIdentity(config, "x/y", async () => currentJobEnv(), failing),
      undefined,
    );
  });

  it("CI watch, draft→ready and cleanup run as the job's account with ccc active globally", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    const job = await makeJob(dataDir, "ci-1", "approved", { dryRun: false, repoSlug: "o/r" });
    await saveJob(dataDir, job);
    const seen: Record<string, string | undefined> = {};
    const engine = new RunnerEngine(config, {
      watchCi: false,
      notify: false,
      ownerlessSweep: false,
    });
    const watcher = new CiWatcher(config, engine, {
      ghIdentity: { resolve: fakeResolver("radiancelux", []), ownerRepo: async () => "o/r" },
      fetchPrCiStatus: async () => {
        seen.ci = jobProcessEnv().PRGENIE_GH_ACCOUNT;
        return {
          status: "success",
          summary: "ok",
          checksUrl: null,
          mergedAt: null,
          source: "github",
        } as never;
      },
      syncDraftReadyForJob: async (j) => {
        seen.draft = jobProcessEnv().PRGENIE_GH_ACCOUNT;
        return { job: j, changed: false } as never;
      },
      cleanupWorktree: async () => {
        seen.cleanup = jobProcessEnv().PRGENIE_GH_ACCOUNT;
      },
    });
    await watcher.refreshJobById(job.id);
    assert.deepEqual(seen, { ci: "radiancelux", draft: "radiancelux", cleanup: "radiancelux" });
    assert.equal(jobProcessEnv().PRGENIE_GH_ACCOUNT, undefined, "nothing leaks outside");
  });

  it("continue_job PR lookup and worktree fetch use the job's account", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    const job = await makeJob(dataDir, "cont-1", "stopped", {
      dryRun: false,
      prUrl: null,
      prNumber: null,
      reviewRound: 1,
      maxRounds: 3,
      worktreePath: "/tmp/wt-cont-1",
      input: { repoPath: "/tmp/repo-cont-1", branch: "feat/c", promptFile: "/p" },
    });
    await saveJob(dataDir, job);
    const seen: string[] = [];
    await prepareJobContinue(
      config,
      { id: job.id, extraRounds: 0 },
      {
        isRunning: () => false,
        ghIdentity: { resolve: fakeResolver("radiancelux", []), ownerRepo: async () => "o/r" },
        findOpenPrOnce: async () => {
          seen.push(`lookup:${jobProcessEnv().PRGENIE_GH_ACCOUNT}`);
          return { pr: null, res: { code: 0, stdout: "[]", stderr: "" } };
        },
        ensureWorktree: (async () => {
          seen.push(`worktree:${jobProcessEnv().PRGENIE_GH_ACCOUNT}`);
          return { path: "/tmp/wt-cont-1", reused: true };
        }) as never,
        gitImpl: async () => ({ code: 1, stdout: "", stderr: "" }),
      },
    ).catch(() => undefined);
    assert.deepEqual(seen, ["lookup:radiancelux", "worktree:radiancelux"]);
  });

  it("archive cleanup and start preflight use the job's account", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    setRepoGhIdentityDepsForTests({
      resolve: fakeResolver("radiancelux", []),
      ownerRepo: async () => "o/r",
    });
    const wt = await mkdtemp(path.join(os.tmpdir(), "lr-286-arch-"));
    const job = await makeJob(dataDir, "arch-1", "approved", { dryRun: false, worktreePath: wt });
    const accounts: Array<string | undefined> = [];
    await tryRemoveJobWorktree(config, job, {
      reason: "archived" as never,
      worktreesRoot: path.dirname(wt),
      gitImpl: async () => {
        accounts.push(jobProcessEnv().PRGENIE_GH_ACCOUNT);
        return { code: 1, stdout: "", stderr: "" };
      },
    }).catch(() => undefined);
    assert.ok(accounts.length > 0);
    assert.ok(accounts.every((a) => a === "radiancelux"));

    let preflightAccount: string | undefined;
    const settings = await loadSettings(dataDir);
    await withRepoGhIdentity(config, "o/r", () =>
      runJobStartPreflight(
        { ok: true, repoPath: "", repoSlug: "o/r", jobType: "code" },
        {},
        settings,
        false,
        {
          ghAuthStatus: async () => {
            preflightAccount = jobProcessEnv().PRGENIE_GH_ACCOUNT;
            return "ok";
          },
          binaryOnPath: async () => true,
        },
      ),
    );
    assert.equal(preflightAccount, "radiancelux");
  });
});

describe("#286 bug 9: draft→ready actually un-drafts the PR", () => {
  type Pull = { draft: boolean; head: { sha: string }; state: string };
  function fakeGh(pull: Pull, opts: { readyMarks?: boolean; readyCode?: number } = {}) {
    const calls: string[][] = [];
    const accounts: (string | undefined)[] = [];
    const gh = async (_cwd: string, args: string[]): Promise<GhResult> => {
      calls.push(args);
      accounts.push(jobProcessEnv().PRGENIE_GH_ACCOUNT);
      if (args[0] === "pr" && args[1] === "ready") {
        if (opts.readyCode) return { code: opts.readyCode, stdout: "", stderr: "GraphQL: boom" };
        if (opts.readyMarks !== false) pull.draft = false;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "api" && /pulls\/\d+$/.test(args[1] ?? "")) {
        return { code: 0, stdout: JSON.stringify(pull), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    };
    return { gh, calls, accounts };
  }

  async function approvedJob(id: string): Promise<JobRecord> {
    const dataDir = await tempDataDir();
    return makeJob(dataDir, id, "approved", {
      dryRun: false,
      repoSlug: "o/r",
      prNumber: 7,
      prUrl: "https://github.com/o/r/pull/7",
      prIsDraft: true,
      lastVerdict: "APPROVE",
      approveHeadSha: "abc",
      readyPromotedAt: null,
      ciStatus: { status: "success", checkedAt: "", source: "github" },
    });
  }

  it("uses gh pr ready (never a REST PATCH) and sets readyPromotedAt only after GitHub says ready", async () => {
    const job = await approvedJob("ready-1");
    const pull = { draft: true, head: { sha: "abc" }, state: "open" };
    const { gh, calls } = fakeGh(pull);
    const res = await syncDraftReadyForJob(job, "/tmp", { gh, now: () => "T" });
    assert.ok(calls.some((a) => a.join(" ") === "pr ready 7 --repo o/r"));
    assert.ok(!calls.some((a) => a.includes("PATCH")), "no REST PATCH");
    assert.equal(res.job.readyPromotedAt, "T");
    assert.equal(res.job.prIsDraft, false);
    assert.equal(res.errorNote, undefined);
  });

  it("does not record promotion when the PR is still a draft afterwards, and retries (bounded)", async () => {
    let job = await approvedJob("ready-2");
    const pull = { draft: true, head: { sha: "abc" }, state: "open" };
    const { gh, calls } = fakeGh(pull, { readyMarks: false });
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (let i = 1; i <= MAX_READY_PROMOTE_ATTEMPTS; i++) {
        const res = await syncDraftReadyForJob(job, "/tmp", { gh });
        job = res.job;
        assert.equal(job.readyPromotedAt, null);
        assert.equal(job.readyPromoteAttempts, i);
        assert.match(res.errorNote ?? "", /still a draft/);
      }
      const readyCalls = () => calls.filter((a) => a[1] === "ready").length;
      assert.equal(readyCalls(), MAX_READY_PROMOTE_ATTEMPTS);
      const after = await syncDraftReadyForJob(job, "/tmp", { gh });
      assert.equal(readyCalls(), MAX_READY_PROMOTE_ATTEMPTS, "stops retrying at the cap");
      assert.equal(after.errorNote, undefined);
    } finally {
      console.warn = warn;
    }
  });

  it("a failing gh pr ready is logged with the attempt count and retried on the next poll", async () => {
    let job = await approvedJob("ready-3");
    const pull = { draft: true, head: { sha: "abc" }, state: "open" };
    const failing = fakeGh(pull, { readyCode: 1 });
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => warnings.push(m);
    try {
      const first = await syncDraftReadyForJob(job, "/tmp", { gh: failing.gh });
      job = first.job;
      assert.match(first.errorNote ?? "", /attempt 1\/\d+, will retry.*GraphQL: boom/);
      assert.ok(warnings.some((w) => w.includes("[draft-pr]")));
    } finally {
      console.warn = warn;
    }
    const ok = fakeGh(pull);
    const second = await syncDraftReadyForJob(job, "/tmp", { gh: ok.gh, now: () => "T2" });
    assert.equal(second.job.readyPromotedAt, "T2");
  });

  it("the CI watcher's promotion and rate-limit read run as the job's account", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    const job = await makeJob(dataDir, "ready-4", "approved", {
      dryRun: false,
      repoSlug: "o/r",
      prNumber: 7,
      prUrl: "https://github.com/o/r/pull/7",
      prIsDraft: true,
      lastVerdict: "APPROVE",
      approveHeadSha: "abc",
      readyPromotedAt: null,
      ciStatus: { status: "success", checkedAt: "2000-01-01T00:00:00.000Z", source: "github" },
      worktreePath: "/tmp",
    });
    await saveJob(dataDir, job);
    const pull = { draft: true, head: { sha: "abc" }, state: "open" };
    const fake = fakeGh(pull);
    let quotaAccount: string | undefined = "unset";
    const engine = new RunnerEngine(config, {
      watchCi: false,
      notify: false,
      ownerlessSweep: false,
    });
    const resolve = async (): Promise<ResolvedGhIdentity> => ({
      ok: true,
      account: "radiancelux",
      token: "tok-radiancelux",
      source: "auto",
      readOnly: false,
      tried: [],
    });
    const watcher = new CiWatcher(config, engine, {
      ghIdentity: { resolve, ownerRepo: async () => "o/r" },
      fetchCoreRemaining: async () => {
        quotaAccount = jobProcessEnv().PRGENIE_GH_ACCOUNT;
        return 1000;
      },
      fetchPrCiStatus: async () =>
        ({
          status: "success",
          summary: "ok",
          checksUrl: null,
          mergedAt: null,
          source: "github",
        }) as never,
      syncDraftReadyForJob: (j, cwd) =>
        syncDraftReadyForJob(j, cwd, { gh: fake.gh, now: () => "T" }),
      cleanupWorktree: async () => {},
    });
    await watcher.tick();
    assert.equal(quotaAccount, "radiancelux");
    const readyIdx = fake.calls.findIndex((a) => a[1] === "ready");
    assert.ok(readyIdx >= 0, "gh pr ready ran");
    assert.equal(fake.accounts[readyIdx], "radiancelux");
    const saved = await loadJob(dataDir, job.id);
    assert.equal(saved?.readyPromotedAt, "T");
    assert.equal(saved?.prIsDraft, false);
  });
});

describe("#286 bug 10: the runner never fights the user's global gh account", () => {
  const GLOBAL = "/home/u/.config/gh";
  function status(active: "radiancelux" | "ccc-radiancelux"): string {
    const line = (acct: string) =>
      `  ✓ Logged in to github.com account ${acct} (keyring)\n  - Active account: ${acct === active}\n`;
    return `github.com\n${line("radiancelux")}\n${line("ccc-radiancelux")}`;
  }
  function fakeGlobalGh(initial: "radiancelux" | "ccc-radiancelux") {
    const state = { active: initial, switches: [] as string[] };
    const runGh = async (args: string[]): Promise<GhResult> => {
      if (args[0] === "auth" && args[1] === "status") {
        return { code: 0, stdout: status(state.active), stderr: "" };
      }
      if (args[0] === "auth" && args[1] === "switch") {
        const u = args[args.indexOf("-u") + 1] as "radiancelux" | "ccc-radiancelux";
        state.switches.push(u);
        state.active = u;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    return { state, runGh };
  }
  async function auditFileWith(events: GhAuthAuditEvent[]): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lr-286-audit-"));
    const file = path.join(dir, "job.jsonl");
    await writeFile(file, events.map((e) => JSON.stringify(e) + "\n").join(""));
    return file;
  }
  const ev = (p: Partial<GhAuthAuditEvent>): GhAuthAuditEvent => ({
    at: "T",
    sub: "switch",
    user: "ccc-radiancelux",
    configDir: null,
    status: 0,
    ...p,
  });

  it("a user switch mid-stage is NOT reverted, only logged, and becomes the new baseline", async () => {
    const gh = fakeGlobalGh("radiancelux");
    const lines: string[] = [];
    const backstop = createGhAccountBackstop({
      startActive: "radiancelux",
      auditFile: await auditFileWith([]),
      log: (l) => void lines.push(l),
      runGh: gh.runGh,
      globalDir: GLOBAL,
    });
    gh.state.active = "ccc-radiancelux"; // the user runs gh auth switch while the agent works
    await backstop();
    assert.deepEqual(gh.state.switches, [], "the runner never switched");
    assert.equal(gh.state.active, "ccc-radiancelux");
    assert.match(lines.join("\n"), /changed from radiancelux to ccc-radiancelux; leaving it/);
    lines.length = 0;
    await backstop();
    assert.deepEqual(lines, [], "no repeat warning: the user's choice is the new baseline");
    assert.deepEqual(gh.state.switches, []);
  });

  it("a switch inside the job's own gh config is contained: nothing to undo", async () => {
    const gh = fakeGlobalGh("radiancelux");
    const lines: string[] = [];
    const backstop = createGhAccountBackstop({
      startActive: "radiancelux",
      auditFile: await auditFileWith([ev({ configDir: "/data/gh-config/job-1" })]),
      log: (l) => void lines.push(l),
      runGh: gh.runGh,
      globalDir: GLOBAL,
    });
    await backstop();
    assert.deepEqual(gh.state.switches, []);
    assert.equal(gh.state.active, "radiancelux");
    assert.match(
      lines.join("\n"),
      /inside the job's private gh config; the global account was not affected/,
    );
  });

  it("undoes a global switch the job's own agent made (audited), right after the stage", async () => {
    const gh = fakeGlobalGh("radiancelux");
    const lines: string[] = [];
    const backstop = createGhAccountBackstop({
      startActive: "radiancelux",
      auditFile: await auditFileWith([ev({ configDir: GLOBAL })]),
      log: (l) => void lines.push(l),
      runGh: gh.runGh,
      globalDir: GLOBAL,
    });
    gh.state.active = "ccc-radiancelux"; // what the agent's audited switch did
    await backstop();
    assert.deepEqual(gh.state.switches, ["radiancelux"]);
    assert.match(lines.join("\n"), /an agent in this job switched .* restored radiancelux/);
  });

  it("leaves it alone when it can't tell (agent switched, then someone else switched again)", () => {
    assert.deepEqual(
      decideGhAccountReconcile({
        previous: "radiancelux",
        current: "other",
        accounts: ["radiancelux", "ccc-radiancelux", "other"],
        events: [ev({ user: "ccc-radiancelux" })],
        globalDir: GLOBAL,
      }).action,
      "leave",
    );
    assert.equal(
      decideGhAccountReconcile({
        previous: "radiancelux",
        current: "ccc-radiancelux",
        accounts: ["radiancelux", "ccc-radiancelux"],
        events: [ev({ status: 1 })],
        globalDir: GLOBAL,
      }).action,
      "leave",
      "a failed switch is not evidence",
    );
  });

  it("the audit shim records gh auth switch with its config dir and runs the real gh", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lr-286-shim-"));
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "gh"), '#!/bin/sh\necho real-gh "$@"\n', { mode: 0o755 });
    const audit = await ghAuditEnv(
      path.join(dir, "data"),
      "job-9",
      `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    );
    assert.ok(audit);
    const shim = path.join(audit.env.PATH!.split(path.delimiter)[0]!, "gh");
    const run = (args: string[], extra: Record<string, string>) =>
      execFileAsync(shim, args, {
        env: { PATH: process.env.PATH, ...audit.env, ...extra } as NodeJS.ProcessEnv,
      });
    const out = await run(["auth", "switch", "-u", "ccc-radiancelux"], {
      GH_CONFIG_DIR: "/data/gh-config/job-9",
    });
    assert.match(out.stdout, /real-gh auth switch -u ccc-radiancelux/);
    await run(["pr", "view", "1"], {});
    await run(["auth", "switch", "--user=radiancelux"], {});
    const { events } = await readGhAuditSince(audit.auditFile, 0);
    assert.deepEqual(
      events.map((e) => [e.sub, e.user, e.configDir, e.status]),
      [
        ["switch", "ccc-radiancelux", "/data/gh-config/job-9", 0],
        ["switch", "radiancelux", null, 0],
      ],
    );
  });
});
