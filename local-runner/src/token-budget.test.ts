import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  accountStageTokens,
  budgetExhausted,
  buildBudgetInfo,
  resolveTokenBudget,
  suggestRaisedBudget,
  usageDelta,
} from "./token-budget.js";
import { AgentRunner, type AgentDriverRunResult } from "./agent.js";
import { JobControl } from "./job-control.js";
import { prepareJobContinue } from "./job-continue.js";
import { runJobLoop } from "./job-runner.js";
import {
  buildJobNotifyPayload,
  enqueueJobTransition,
  listOutboxRecords,
  notifyEventForJob,
  runCheckpointTick,
} from "./notify-outbox.js";
import { upgradeWebhookEvents, JOB_NOTIFY_EVENTS } from "./notify-config.js";
import { loadSettings, saveSettings, parseTokenBudget } from "./settings.js";
import {
  normalizeContinueJobArgs,
  normalizeStartJobArgs,
  parseSettingsPatch,
} from "./settings-validation.js";
import { createJob, loadJob, saveJob } from "./store.js";
import { makeJob, notifyTestConfig, tempDataDir } from "./notify-test-fixtures.js";
import type { TokenUsage } from "./types.js";

const execFileAsync = promisify(execFile);
const PR = "https://github.com/example/repo/pull/7";

function u(input: number, output = 0, cacheRead = 0): TokenUsage {
  return { input, output, cacheRead, cacheWrite: 0, total: input + output + cacheRead };
}

describe("token accounting (#280)", () => {
  it("usageDelta never goes negative", () => {
    assert.deepEqual(usageDelta(u(10, 5), u(4, 9)), u(0, 4));
  });

  it("attributes new log usage to the stage and the current round, once", async () => {
    const job = await makeJob(await tempDataDir(), "acc", "reviewing", {
      reviewRound: 0,
      prUrl: PR,
    });
    accountStageTokens(job, "building", u(100));
    job.reviewRound = 1;
    accountStageTokens(job, "reviewing", u(150, 50));
    // Overlapping call with the same total adds nothing (parallel arena seats).
    accountStageTokens(job, "reviewing", u(150, 50));
    job.roundHistory = [
      { round: 1, verdict: "CHANGES", at: "", findings: [], filesChanged: [], headSha: null },
    ];
    accountStageTokens(job, "fixing", u(300, 50));
    assert.equal(job.tokensByStage!.build.total, 100);
    assert.equal(job.tokensByStage!.review.total, 100);
    assert.equal(job.tokensByStage!.fix.total, 150);
    const t = job.roundHistory[0].tokens!;
    assert.equal(t.review!.total, 100);
    assert.equal(t.fix!.total, 150);
    assert.equal(t.total.total, 250);
  });

  it("resolves the budget: job value wins, 0/null turn it off", () => {
    assert.equal(resolveTokenBudget(undefined, 500_000), 500_000);
    assert.equal(resolveTokenBudget(200_000, 500_000), 200_000);
    assert.equal(resolveTokenBudget(null, 500_000), null);
    assert.equal(resolveTokenBudget(0, 500_000), null);
    assert.equal(resolveTokenBudget(undefined, null), null);
  });

  it("budget info carries usage and a ready continue_job call with a raised budget", async () => {
    const job = await makeJob(await tempDataDir(), "bi", "budget_exceeded", {
      tokenBudget: 100_000,
      tokenUsage: u(120_000),
      budgetPause: {
        at: "",
        budget: 100_000,
        used: 120_000,
        resumeStage: "fixing",
        after: "reviewing",
      },
    });
    assert.ok(budgetExhausted(job));
    const info = buildBudgetInfo(job);
    assert.equal(info.overBy, 20_000);
    assert.equal(info.resumeStage, "fixing");
    assert.equal(info.suggestedBudget, suggestRaisedBudget(100_000, 120_000));
    assert.ok(info.suggestedBudget > 120_000);
    assert.deepEqual(info.continue.args, { id: "bi", tokenBudget: info.suggestedBudget });
  });
});

describe("token budget settings + validation (#280)", () => {
  it("settings default, patch and clear", async () => {
    const dataDir = await tempDataDir();
    assert.equal((await loadSettings(dataDir)).tokenBudget, null);
    assert.equal((await loadSettings(dataDir)).scopedReview.enabled, false);
    await saveSettings(
      dataDir,
      parseSettingsPatch({
        tokenBudget: 750_000,
        scopedReview: { enabled: true, followUpTarget: "issue" },
      }),
    );
    let s = await loadSettings(dataDir);
    assert.equal(s.tokenBudget, 750_000);
    assert.deepEqual(s.scopedReview, { enabled: true, followUpTarget: "issue" });
    await saveSettings(dataDir, parseSettingsPatch({ tokenBudget: null }));
    s = await loadSettings(dataDir);
    assert.equal(s.tokenBudget, null);
    assert.equal(s.scopedReview.followUpTarget, "issue");
    assert.equal(parseTokenBudget("abc"), null);
  });

  it("rejects bad budgets and follow-up targets", () => {
    assert.throws(() => parseSettingsPatch({ tokenBudget: -5 }), /tokenBudget/);
    assert.throws(() => parseSettingsPatch({ tokenBudget: 10 }), /between/);
    assert.throws(
      () => parseSettingsPatch({ scopedReview: { followUpTarget: "slack" } }),
      /followUpTarget/,
    );
    assert.throws(
      () => normalizeStartJobArgs({ branch: "b", dryRun: true, tokenBudget: 1.5 }),
      /tokenBudget/,
    );
  });

  it("start_job and continue_job accept the new options", () => {
    const a = normalizeStartJobArgs({
      branch: "b",
      dryRun: true,
      tokenBudget: 400_000,
      scopedReview: true,
      followUpTarget: "issue",
    });
    assert.equal(a.tokenBudget, 400_000);
    assert.equal(a.scopedReview, true);
    assert.equal(a.followUpTarget, "issue");
    assert.equal(normalizeContinueJobArgs({ id: "x", tokenBudget: 900_000 }).tokenBudget, 900_000);
    assert.equal(normalizeContinueJobArgs({ id: "x", tokenBudget: 0 }).tokenBudget, 0);
    assert.equal(normalizeContinueJobArgs({ id: "x" }).tokenBudget, undefined);
  });

  it("pre-#280 webhook event lists that wanted checkpoints also get budget_exceeded", () => {
    assert.deepEqual(upgradeWebhookEvents(["changes_remaining", "failed"], undefined), [
      "changes_remaining",
      "budget_exceeded",
      "failed",
    ]);
    assert.deepEqual(upgradeWebhookEvents(["failed"], undefined), ["failed"]);
    // A list saved by this version keeps the owner's choice.
    assert.deepEqual(upgradeWebhookEvents(["changes_remaining"], 2), ["changes_remaining"]);
    assert.ok(JOB_NOTIFY_EVENTS.includes("budget_exceeded"));
  });
});

describe("budget_exceeded notify (#280)", () => {
  it("maps the stage to the event and puts budget + tokens in the payload", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    const job = await makeJob(dataDir, "bn", "budget_exceeded", {
      prUrl: PR,
      reviewRound: 1,
      tokenBudget: 100_000,
      tokenUsage: u(130_000),
      budgetPause: {
        at: "",
        budget: 100_000,
        used: 130_000,
        resumeStage: "fixing",
        after: "reviewing",
      },
    });
    const info = notifyEventForJob(job)!;
    assert.equal(info.event, "budget_exceeded");
    const p = buildJobNotifyPayload(config, job, info);
    assert.equal(p.budget!.used, 130_000);
    assert.equal(p.tokens!.budget, 100_000);
    assert.match(p.text, /Token budget reached/);
    assert.match(p.text, /tokenBudget/);
  });

  it("includes tokens in round-cap checkpoint payloads too", async () => {
    const dataDir = await tempDataDir();
    const job = await makeJob(dataDir, "cr", "changes_remaining", {
      prUrl: PR,
      tokenUsage: u(50_000),
      roundHistory: [
        {
          round: 3,
          verdict: "CHANGES",
          at: "",
          findings: ["x"],
          filesChanged: [],
          headSha: null,
          tokens: { review: u(10_000), fix: null, total: u(10_000) },
        },
      ],
    });
    const p = buildJobNotifyPayload(notifyTestConfig(dataDir), job, notifyEventForJob(job)!);
    assert.ok(p.checkpoint);
    assert.equal(p.tokens!.used!.total, 50_000);
    assert.deepEqual(p.tokens!.perRound, [{ round: 3, total: 10_000 }]);
  });

  it("a waiting budget pause sends reminders and never auto-continues", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    await saveSettings(dataDir, {
      webhook: { url: "https://hooks.example/pm" },
      checkpointPolicy: { mode: "auto", autoContinueAfterMs: 1000, reminderIntervalMs: 60_000 },
    });
    const job = await makeJob(dataDir, "br", "budget_exceeded", {
      prUrl: PR,
      reviewRound: 1,
      tokenBudget: 1_000,
      tokenUsage: u(2_000),
      budgetPause: {
        at: "",
        budget: 1_000,
        used: 2_000,
        resumeStage: "reviewing",
        after: "fixing",
      },
    });
    await saveJob(dataDir, job);
    const saved = (await loadJob(dataDir, "br"))!;
    const { record } = await enqueueJobTransition(config, saved);
    assert.equal(record!.event, "budget_exceeded");
    let continued = 0;
    const res = await runCheckpointTick(config, [saved], {
      now: () => Date.now() + 2 * 60 * 60_000,
      continueJob: async () => {
        continued += 1;
      },
    });
    assert.equal(continued, 0);
    assert.equal(res.reminders.length, 1);
    const recs = await listOutboxRecords(dataDir);
    const reminder = recs.find((r) => r.reminderOf);
    assert.equal(reminder!.event, "budget_exceeded");
    assert.ok(reminder!.payload.budget);
  });
});

/** Dry-run agent that "spends" 600 tokens per stage by writing a usage line to the job log. */
class SpendingRunner extends AgentRunner {
  calls = 0;
  override async run(opts: Parameters<AgentRunner["run"]>[0]): Promise<AgentDriverRunResult> {
    this.calls += 1;
    await appendFile(
      opts.logPath,
      `${JSON.stringify({ type: "result", usage: { input_tokens: 500, output_tokens: 100 } })}\n`,
    );
    this.emit("line", '{"type":"assistant","message":{}}');
    return {
      code: 0,
      output:
        "done\n\nPROVE: EVIDENCE\n$ pnpm test\n# pass 12\n# fail 0\nall tests passed in the worktree\n",
    };
  }
  override kill(): void {}
}

async function gitRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(os.tmpdir(), "lr-budget-loop-"));
  await execFileAsync("git", ["-C", repo, "init", "-b", "main"]);
  await execFileAsync("git", [
    "-C",
    repo,
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "commit",
    "--allow-empty",
    "-m",
    "i",
  ]);
  await writeFile(path.join(repo, "p.md"), "# p\n");
  return repo;
}

describe("budget pause/resume in the job loop (#280)", () => {
  it("pauses after the stage that spends the budget, then resumes where it paused", async () => {
    const dataDir = await tempDataDir();
    const repo = await gitRepo();
    const config = { ...notifyTestConfig(dataDir), dryRun: true };
    await saveSettings(dataDir, {
      tokenBudget: 1_000,
      watchdog: { inactivityMs: 300_000, stageCapMs: 300_000, recoveryAttempts: 0 },
    });
    const job = await createJob(
      dataDir,
      {
        repoPath: repo,
        branch: "feat/budget",
        promptFile: path.join(repo, "p.md"),
        maxRounds: 3,
        dryRun: true,
      },
      { model: "composer-2.5", dryRun: true, config },
    );
    assert.equal(job.tokenBudget, 1_000);
    job.prUrl = PR;
    job.prNumber = 7;
    job.worktreePath = repo;
    const runner = new SpendingRunner();
    await runJobLoop(config, job, JobControl.fromPersisted(job), {
      agentRunner: runner,
      ghIdentity: async () => ({ kind: "none" }),
    });
    // build 600 → review r1 1200 (CHANGES) → over budget before the fix.
    assert.equal(job.stage, "budget_exceeded");
    assert.equal(runner.calls, 2);
    assert.equal(job.reviewRound, 1);
    assert.deepEqual(
      {
        resume: job.budgetPause!.resumeStage,
        after: job.budgetPause!.after,
        used: job.budgetPause!.used,
      },
      { resume: "fixing", after: "reviewing", used: 1_200 },
    );
    assert.equal(job.tokensByStage!.build.total, 600);
    assert.equal(job.tokensByStage!.review.total, 600);
    assert.equal(job.roundHistory![0].tokens!.review!.total, 600);
    const recs = await listOutboxRecords(dataDir);
    const rec = recs.find((r) => r.event === "budget_exceeded")!;
    assert.ok(rec, "budget_exceeded transition recorded");
    assert.equal(rec.payload.budget!.used, 1_200);

    // Continue without room is refused with a suggestion; a raised budget resumes at the fix.
    await assert.rejects(
      prepareJobContinue(config, { id: job.id }, { isRunning: () => false }),
      /tokenBudget above 1200/,
    );
    const { job: resumed } = await prepareJobContinue(
      config,
      { id: job.id, tokenBudget: 10_000 },
      { isRunning: () => false },
    );
    assert.equal(resumed.stage, "fixing");
    assert.equal(resumed.maxRounds, 3);
    assert.equal(resumed.budgetPause, null);
    assert.equal(resumed.continueHistory!.at(-1)!.resumedFromBudget, "fixing");
    assert.equal(resumed.continueHistory!.at(-1)!.newTokenBudget, 10_000);

    await runJobLoop(config, resumed, JobControl.fromPersisted(resumed), {
      agentRunner: runner,
      ghIdentity: async () => ({ kind: "none" }),
    });
    // fix r1 → review r2 (CHANGES) → fix r2 → review r3 (dry run approves at the cap).
    assert.equal(resumed.stage, "approved");
    assert.equal(runner.calls, 6);
    assert.equal(resumed.tokenUsage!.total, 3_600);
    const r1 = resumed.roundHistory!.find((r) => r.round === 1)!;
    assert.equal(r1.tokens!.total.total, 1_200);
    assert.equal(resumed.tokensByStage!.fix.total, 1_200);
    assert.equal(resumed.tokensByStage!.review.total, 1_800);
  });

  it("pauses before the next review when the fix spends the budget", async () => {
    const dataDir = await tempDataDir();
    const repo = await gitRepo();
    const config = { ...notifyTestConfig(dataDir), dryRun: true };
    await saveSettings(dataDir, {
      watchdog: { inactivityMs: 300_000, stageCapMs: 300_000, recoveryAttempts: 0 },
    });
    const job = await createJob(
      dataDir,
      {
        repoPath: repo,
        branch: "feat/budget2",
        promptFile: path.join(repo, "p.md"),
        maxRounds: 3,
        dryRun: true,
        tokenBudget: 1_500,
      },
      { model: "composer-2.5", dryRun: true, config },
    );
    job.prUrl = PR;
    job.prNumber = 7;
    job.worktreePath = repo;
    await runJobLoop(config, job, JobControl.fromPersisted(job), {
      agentRunner: new SpendingRunner(),
      ghIdentity: async () => ({ kind: "none" }),
    });
    // build 600 → review 1200 → fix 1800 ≥ 1500 → pause before review r2.
    assert.equal(job.stage, "budget_exceeded");
    assert.equal(job.budgetPause!.resumeStage, "reviewing");
    assert.equal(job.budgetPause!.after, "fixing");
    const { job: resumed } = await prepareJobContinue(
      config,
      { id: job.id, tokenBudget: 0 },
      { isRunning: () => false },
    );
    assert.equal(resumed.stage, "reviewing");
    assert.equal(resumed.tokenBudget, null);
    assert.equal(resumed.reviewRound, 1);
    await runJobLoop(config, resumed, JobControl.fromPersisted(resumed), {
      agentRunner: new SpendingRunner(),
      ghIdentity: async () => ({ kind: "none" }),
    });
    assert.equal(resumed.stage, "approved");
    assert.equal(resumed.reviewRound, 3);
  });
});
