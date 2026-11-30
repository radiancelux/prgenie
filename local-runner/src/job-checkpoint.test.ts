import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildCheckpointInfo, decideCheckpointAction } from "./job-checkpoint.js";
import {
  assessLoop,
  extractFindings,
  findingSimilarity,
  recordReviewRound,
} from "./round-history.js";
import { DEFAULT_CHECKPOINT_POLICY } from "./notify-config.js";
import {
  deliverDueNotifications,
  enqueueJobTransition,
  listOutboxRecords,
  runCheckpointTick,
} from "./notify-outbox.js";
import { prepareJobContinue } from "./job-continue.js";
import { loadJob, saveJob } from "./store.js";
import { saveSettings } from "./settings.js";
import { fakeFetch, makeJob, notifyTestConfig, tempDataDir } from "./notify-test-fixtures.js";
import type { CheckpointPolicy, JobRoundSummary } from "./types.js";

const execFileAsync = promisify(execFile);
const HOOK = "https://hooks.example/pm";

function round(
  n: number,
  findings: string[],
  headSha: string | null = `sha${n}`,
  verdict: "CHANGES" | "APPROVE" = "CHANGES",
): JobRoundSummary {
  return {
    round: n,
    verdict,
    at: new Date().toISOString(),
    findings,
    filesChanged: [`f${n}.ts`],
    headSha,
  };
}

describe("round findings + loop detection (#277)", () => {
  it("extracts bullet findings and drops VERDICT lines", () => {
    const text = [
      "Review summary",
      "- `src/a.ts`: null check missing in parseUser",
      "* Tests do not cover the 404 branch",
      "1. Rename helper for clarity",
      "VERDICT: CHANGES",
    ].join("\n");
    assert.deepEqual(extractFindings(text), [
      "src/a.ts: null check missing in parseUser",
      "Tests do not cover the 404 branch",
      "Rename helper for clarity",
    ]);
  });

  it("falls back to prose sentences when there are no bullets", () => {
    const f = extractFindings(
      "The handler ignores errors from fetch. Please add a retry.\nVERDICT: CHANGES",
    );
    assert.equal(f.length, 2);
  });

  it("scores similar findings high and different ones low", () => {
    assert.ok(
      findingSimilarity(
        "null check missing in parseUser (src/a.ts)",
        "src/a.ts parseUser still missing null check",
      ) >= 0.5,
    );
    assert.ok(
      findingSimilarity("null check missing in parseUser", "README typo in install section") < 0.2,
    );
  });

  it("flags a loop when the latest round mostly repeats earlier findings", () => {
    const loop = assessLoop([
      round(1, ["parseUser missing null check in src/a.ts", "404 branch untested in api tests"]),
      round(2, [
        "src/a.ts parseUser still missing the null check",
        "404 branch in api tests still untested",
      ]),
    ]);
    assert.equal(loop.suspected, true);
    assert.equal(loop.repeatRatio, 1);
    assert.equal(loop.repeatedFindings[0].seenInRound, 1);
  });

  it("does not flag converging rounds with new findings", () => {
    const loop = assessLoop([
      round(1, ["parseUser missing null check in src/a.ts", "404 branch untested"]),
      round(2, ["rename helper formatDate for clarity"]),
    ]);
    assert.equal(loop.suspected, false);
  });

  it("flags a fixer that produced no new commit between rounds", () => {
    const loop = assessLoop([
      round(1, ["a thing"], "same"),
      round(2, ["other thing entirely"], "same"),
    ]);
    assert.equal(loop.suspected, true);
    assert.match(loop.reasons.join(), /no new commits/);
  });

  it("records files changed per round from git", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "lr-rounds-"));
    const g = (...a: string[]) => execFileAsync("git", ["-C", repo, ...a]);
    await g("init", "-b", "main");
    await g("config", "user.email", "t@example.com");
    await g("config", "user.name", "t");
    await writeFile(path.join(repo, "a.ts"), "1\n");
    await g("add", ".");
    await g("commit", "-m", "base");
    const base = (await g("rev-parse", "HEAD")).stdout.trim();
    await writeFile(path.join(repo, "b.ts"), "2\n");
    await g("add", ".");
    await g("commit", "-m", "r1");
    const r1 = (await g("rev-parse", "HEAD")).stdout.trim();
    const job = await makeJob("/tmp", "rh", "reviewing", { baseSha: base, reviewRound: 1 });
    await recordReviewRound(job, {
      verdict: "CHANGES",
      reviewerText: "- fix b",
      cwd: repo,
      headSha: r1,
    });
    await writeFile(path.join(repo, "c.ts"), "3\n");
    await g("add", ".");
    await g("commit", "-m", "r2");
    const r2 = (await g("rev-parse", "HEAD")).stdout.trim();
    job.reviewRound = 2;
    await recordReviewRound(job, {
      verdict: "CHANGES",
      reviewerText: "- fix c",
      cwd: repo,
      headSha: r2,
    });
    assert.deepEqual(
      job.roundHistory?.map((r) => r.filesChanged),
      [["b.ts"], ["c.ts"]],
    );
    assert.deepEqual(
      job.roundHistory?.map((r) => r.findings),
      [["fix b"], ["fix c"]],
    );
  });
});

describe("checkpoint info (#277)", () => {
  const policy = (p: Partial<CheckpointPolicy> = {}): CheckpointPolicy => ({
    ...DEFAULT_CHECKPOINT_POLICY,
    ...p,
  });

  it("wait: carries rounds, loop check and a ready continue_job call", async () => {
    const job = await makeJob("/tmp", "cp1", "changes_remaining", {
      roundHistory: [round(1, ["a"]), round(2, ["b"]), round(3, ["c"])],
    });
    const info = buildCheckpointInfo(job, policy(), Date.now());
    assert.equal(info.policy, "wait");
    assert.equal(info.rounds.length, 3);
    assert.equal(info.loop.suspected, false);
    assert.equal(info.suggestedExtraRounds, 2);
    assert.deepEqual(info.continue?.args, { id: "cp1", extraRounds: 2 });
    assert.equal(info.continue?.http.path, "/api/jobs/cp1/continue");
    assert.equal(info.autoContinueAt, null);
    assert.match(info.waitReason ?? "", /policy is wait/);
  });

  it("auto: schedules an auto-continue unless loop detection flags repeats", async () => {
    const t0 = Date.parse("2026-11-30T20:37:00Z");
    const ok = await makeJob("/tmp", "cp2", "changes_remaining", {
      roundHistory: [round(1, ["parseUser null check"]), round(2, ["rename formatDate"])],
    });
    const auto = buildCheckpointInfo(
      ok,
      policy({ mode: "auto", autoContinueAfterMs: 600_000 }),
      t0,
    );
    assert.equal(auto.autoContinueAt, "2026-11-30T20:47:00.000Z");
    assert.equal(auto.waitReason, null);
    const looping = await makeJob("/tmp", "cp3", "changes_remaining", {
      roundHistory: [
        round(1, ["parseUser missing null check in src/a.ts"]),
        round(2, ["src/a.ts parseUser still missing null check"]),
      ],
    });
    const flagged = buildCheckpointInfo(looping, policy({ mode: "auto" }), t0);
    assert.equal(flagged.autoContinueAt, null);
    assert.equal(flagged.suggestedExtraRounds, null);
    assert.match(flagged.waitReason ?? "", /Loop detection flagged repeats/);
  });

  it("never goes past the hard ceiling", async () => {
    const job = await makeJob("/tmp", "cp4", "changes_remaining", { maxRounds: 6, reviewRound: 6 });
    const capped = buildCheckpointInfo(
      job,
      policy({ mode: "auto", maxTotalRounds: 6 }),
      Date.now(),
    );
    assert.equal(capped.remainingRounds, 0);
    assert.equal(capped.continue, null);
    assert.equal(capped.autoContinueAt, null);
    assert.match(capped.waitReason ?? "", /ceiling reached/);
    const near = buildCheckpointInfo(
      job,
      policy({ mode: "auto", maxTotalRounds: 7, autoExtraRounds: 3 }),
      Date.now(),
    );
    assert.equal(near.suggestedExtraRounds, 1);
  });

  it("decides reminders on the interval up to maxReminders, and auto-continue when due", async () => {
    const t0 = 1_000_000;
    const job = await makeJob("/tmp", "cp5", "changes_remaining");
    const wait = buildCheckpointInfo(
      job,
      policy({ reminderIntervalMs: 600_000, maxReminders: 2 }),
      t0,
    );
    const st = { reminders: 0, lastReminderAt: null, autoContinue: null };
    assert.equal(decideCheckpointAction(wait, st, t0, t0 + 599_000).kind, "none");
    assert.deepEqual(decideCheckpointAction(wait, st, t0, t0 + 600_000), {
      kind: "remind",
      reminder: 1,
    });
    assert.equal(
      decideCheckpointAction(
        wait,
        { ...st, reminders: 2, lastReminderAt: new Date(t0).toISOString() },
        t0,
        t0 + 9e9,
      ).kind,
      "none",
    );
    const auto = buildCheckpointInfo(
      job,
      policy({ mode: "auto", autoContinueAfterMs: 60_000, reminderIntervalMs: 300_000 }),
      t0,
    );
    assert.equal(decideCheckpointAction(auto, st, t0, t0 + 59_000).kind, "none");
    assert.deepEqual(decideCheckpointAction(auto, st, t0, t0 + 60_000), {
      kind: "auto_continue",
      extraRounds: 2,
    });
  });
});

describe("checkpoint tick: reminders and auto-continue (#277)", () => {
  let dataDir = "";
  beforeEach(async () => {
    dataDir = await tempDataDir();
  });

  it("a waiting checkpoint is never silent: reminds on the interval, a bounded number of times", async () => {
    await saveSettings(dataDir, {
      webhook: { url: HOOK },
      checkpointPolicy: { reminderIntervalMs: 600_000, maxReminders: 2 },
    });
    const config = notifyTestConfig(dataDir);
    const t0 = Date.parse("2026-11-30T20:37:00Z");
    let now = t0;
    const job = await makeJob(dataDir, "fbb21bc2", "changes_remaining", {
      stageChangedAt: new Date(t0).toISOString(),
    });
    await enqueueJobTransition(config, job, { now: () => now });
    const f = fakeFetch([200]);
    const tick = () => runCheckpointTick(config, [job], { now: () => now });
    assert.deepEqual((await tick()).reminders, []);
    now += 600_000;
    assert.deepEqual((await tick()).reminders, ["fbb21bc2:changes_remaining:5:reminder-1"]);
    assert.deepEqual((await tick()).reminders, [], "not again before the interval");
    now += 600_000;
    assert.equal((await tick()).reminders.length, 1);
    now += 600_000;
    assert.equal((await tick()).reminders.length, 0, "maxReminders reached");
    await deliverDueNotifications(config, { fetchImpl: f.impl, now: () => now });
    const bodies = f.calls.map((c) => JSON.parse(c.body));
    assert.deepEqual(bodies.map((b) => b.reminder ?? 0).sort(), [0, 1, 2]);
    const r1 = bodies.find((b) => b.reminder === 1);
    assert.equal(r1.idempotencyKey, "fbb21bc2:changes_remaining:5:reminder-1");
    assert.match(r1.text, /^Reminder 1\/2: feat\/x has waited 10 min/);
    assert.ok(r1.checkpoint.continue);
  });

  it("auto policy continues once with extra rounds when nobody responds", async () => {
    await saveSettings(dataDir, {
      checkpointPolicy: { mode: "auto", autoContinueAfterMs: 60_000 },
    });
    const config = notifyTestConfig(dataDir);
    const t0 = Date.now();
    let now = t0;
    const job = await makeJob(dataDir, "auto1", "changes_remaining", {
      stageChangedAt: new Date(t0).toISOString(),
    });
    await enqueueJobTransition(config, job, { now: () => now });
    const calls: [string, number][] = [];
    const deps = {
      now: () => now,
      continueJob: async (id: string, extra: number) => {
        calls.push([id, extra]);
      },
    };
    await runCheckpointTick(config, [job], deps);
    assert.equal(calls.length, 0);
    now += 60_000;
    // Two runners ticking at once still continue exactly once.
    await Promise.all([
      runCheckpointTick(config, [job], deps),
      runCheckpointTick(config, [job], deps),
    ]);
    await runCheckpointTick(config, [job], deps);
    assert.deepEqual(calls, [["auto1", 2]]);
    const [rec] = await listOutboxRecords(dataDir);
    assert.equal(rec.checkpoint?.autoContinue?.status, "done");
  });

  it("auto policy waits (and keeps reminding) when loop detection flags repeats", async () => {
    await saveSettings(dataDir, {
      webhook: { url: HOOK },
      checkpointPolicy: { mode: "auto", autoContinueAfterMs: 60_000, reminderIntervalMs: 300_000 },
    });
    const config = notifyTestConfig(dataDir);
    const t0 = Date.now();
    let now = t0;
    const job = await makeJob(dataDir, "loopy", "changes_remaining", {
      stageChangedAt: new Date(t0).toISOString(),
      roundHistory: [
        round(1, ["parseUser missing null check in src/a.ts"]),
        round(2, ["src/a.ts parseUser still missing null check"]),
      ],
    });
    const { record } = await enqueueJobTransition(config, job, { now: () => now });
    assert.match(record!.payload.checkpoint!.waitReason ?? "", /Loop detection/);
    assert.match(record!.payload.text, /Checkpoint waiting: Loop detection flagged repeats/);
    let continued = 0;
    now += 300_000;
    const res = await runCheckpointTick(config, [job], {
      now: () => now,
      continueJob: async () => {
        continued += 1;
      },
    });
    assert.equal(continued, 0);
    assert.equal(res.reminders.length, 1);
  });

  it("a failed auto-continue falls back to reminders", async () => {
    await saveSettings(dataDir, {
      webhook: { url: HOOK },
      checkpointPolicy: { mode: "auto", autoContinueAfterMs: 60_000 },
    });
    const config = notifyTestConfig(dataDir);
    let now = Date.now();
    const job = await makeJob(dataDir, "af", "changes_remaining", {
      stageChangedAt: new Date(now).toISOString(),
    });
    await enqueueJobTransition(config, job, { now: () => now });
    now += 60_000;
    const deps = {
      now: () => now,
      continueJob: async () => {
        throw new Error("worktree missing");
      },
    };
    await runCheckpointTick(config, [job], deps);
    const second = await runCheckpointTick(config, [job], deps);
    assert.equal(second.reminders.length, 1);
    const recs = await listOutboxRecords(dataDir);
    const cp = recs.find((r) => !r.reminderOf)!;
    assert.equal(cp.checkpoint?.autoContinue?.status, "failed");
    assert.match(cp.checkpoint?.autoContinue?.error ?? "", /worktree missing/);
  });

  it("one continue_job call resumes fix→review from the checkpoint and keeps notify", async () => {
    await saveSettings(dataDir, { webhook: { url: HOOK } });
    const config = notifyTestConfig(dataDir);
    const job = await makeJob(dataDir, "resume", "changes_remaining", {
      input: { repoPath: "/repo", branch: "feat/x", promptFile: "/p", notify: { url: HOOK } },
      worktreePath: dataDir,
      dryRun: true,
    });
    await saveJob(dataDir, job);
    const seqBefore = (await loadJob(dataDir, "resume"))!.stageSeq!;
    const { record } = await enqueueJobTransition(config, (await loadJob(dataDir, "resume"))!);
    const call = record!.payload.checkpoint!.continue!;
    const result = await prepareJobContinue(config, call.args, { isRunning: () => false });
    assert.equal(result.job.stage, "fixing");
    assert.equal(result.job.maxRounds, 5);
    const after = (await loadJob(dataDir, "resume"))!;
    assert.deepEqual(after.input.notify, { url: HOOK });
    assert.equal(after.stageSeq, seqBefore + 1);
    // No reminder for a checkpoint that was continued.
    const res = await runCheckpointTick(config, [after], { now: () => Date.now() + 9e9 });
    assert.equal(res.reminders.length, 0);
  });
});
