import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { saveSettings } from "./settings.js";
import {
  deliverDueNotifications,
  enqueueJobTransition,
  listOutboxRecords,
  notificationsByJob,
  notifyEventForJob,
  outboxDir,
  pruneOutbox,
  reconcileJobTransitions,
  OUTBOX_RETENTION_MS,
  RECONCILE_LOOKBACK_MS,
} from "./notify-outbox.js";
import { verifyWebhookSignature } from "./notify-delivery.js";
import { fakeFetch, makeJob, notifyTestConfig, tempDataDir } from "./notify-test-fixtures.js";
import { jobLogFile } from "./paths.js";
import type { JobStage } from "./types.js";

const SECRET = "s3cret-s3cret-s3cret";
const HOOK = "https://hooks.example/runner?key=abc";

describe("notify event mapping (#277)", () => {
  const cases: [JobStage, string | null, string, boolean][] = [
    ["approved", null, "approved", false],
    ["changes_remaining", null, "changes_remaining", false],
    ["failed", "fixer exited 1", "failed", false],
    ["stuck", "Watchdog exhausted (review)", "stuck", true],
    ["stuck", "Branch not pushed", "stuck", false],
    ["stopped", null, "stopped", false],
    ["interrupted", "Interrupted (worker_exit); use continue_job to resume.", "interrupted", false],
    ["interrupted", "Interrupted (worker_watchdog: stage budget); use continue_job", "stuck", true],
  ];
  for (const [stage, error, event, watchdog] of cases) {
    it(`${stage}${error ? ` (${error.slice(0, 24)})` : ""} → ${event}`, async () => {
      const job = await makeJob("/tmp", "j", stage, { error });
      const info = notifyEventForJob(job);
      assert.equal(info?.event, event);
      assert.equal(info?.watchdog, watchdog);
    });
  }
  it("active stages are not events", async () => {
    for (const stage of ["building", "reviewing", "fixing"] as JobStage[]) {
      assert.equal(notifyEventForJob(await makeJob("/tmp", "j", stage)), null);
    }
  });
});

describe("notify outbox (#277)", () => {
  let dataDir = "";
  beforeEach(async () => {
    dataDir = await tempDataDir();
  });

  it("records each transition once (dedupe across repeated enqueues)", async () => {
    await saveSettings(dataDir, { webhook: { url: HOOK, secret: SECRET } });
    const config = notifyTestConfig(dataDir);
    const job = await makeJob(dataDir, "job1", "failed", { error: "boom" });
    const a = await enqueueJobTransition(config, job);
    const b = await enqueueJobTransition(config, job);
    const c = await Promise.all([1, 2, 3].map(() => enqueueJobTransition(config, job)));
    assert.equal(a.created, true);
    assert.equal(b.created, false);
    assert.ok(c.every((r) => !r.created));
    assert.equal((await listOutboxRecords(dataDir)).length, 1);
    assert.equal(a.record?.idempotencyKey, "job1:failed:5");
    // A new transition of the same job (new stageSeq) is a new event.
    const d = await enqueueJobTransition(config, { ...job, stageSeq: 7 });
    assert.equal(d.created, true);
    assert.equal(d.record?.idempotencyKey, "job1:failed:7");
  });

  it("writes the record before sending: a crash mid-send leaves it pending and a restart resumes", async () => {
    await saveSettings(dataDir, { webhook: { url: HOOK, secret: SECRET } });
    const config = notifyTestConfig(dataDir);
    const job = await makeJob(dataDir, "job2", "changes_remaining");
    await enqueueJobTransition(config, job);
    // "Crash": the process dies before any send. The record is on disk, pending.
    const files = await readdir(outboxDir(dataDir));
    assert.deepEqual(
      files.filter((f) => f.endsWith(".json")),
      ["job2--changes_remaining--5.json"],
    );
    const onDisk = JSON.parse(await readFile(`${outboxDir(dataDir)}/${files[0]}`, "utf8"));
    assert.equal(onDisk.deliveries[0].status, "pending");
    // "Restart": a fresh deliver pass picks it up.
    const f = fakeFetch([200]);
    const sum = await deliverDueNotifications(config, { fetchImpl: f.impl });
    assert.equal(sum.delivered, 1);
    assert.equal(f.calls.length, 1);
    const body = JSON.parse(f.calls[0].body);
    assert.equal(body.event, "changes_remaining");
    assert.equal(body.idempotencyKey, "job2:changes_remaining:5");
    assert.equal(body.jobId, "job2");
    assert.equal(body.repo, "southline-tech/genuine-flutter");
    assert.deepEqual(body.rounds, { used: 3, max: 3 });
    assert.equal(body.dashboardUrl, "http://127.0.0.1:9473/?job=job2");
    assert.ok(body.checkpoint, "round-cap event carries checkpoint details");
    assert.ok(
      verifyWebhookSignature(SECRET, f.calls[0].headers["x-prgenie-signature"], f.calls[0].body),
    );
    // Delivered records are not re-sent.
    const again = await deliverDueNotifications(config, { fetchImpl: f.impl });
    assert.equal(again.attempted, 0);
    assert.equal(f.calls.length, 1);
  });

  it("a crash after claiming (lease held) is retried once the lease expires, same idempotency key", async () => {
    await saveSettings(dataDir, { webhook: { url: HOOK } });
    const config = notifyTestConfig(dataDir);
    await enqueueJobTransition(config, await makeJob(dataDir, "job3", "stuck"));
    let now = Date.now();
    const keys: string[] = [];
    // First runner hangs mid-send (never resolves) — simulates a process that died holding a lease.
    const hang = (async (_u: unknown, init?: RequestInit) => {
      keys.push(new Headers(init?.headers).get("idempotency-key")!);
      return new Promise<Response>(() => undefined);
    }) as typeof fetch;
    void deliverDueNotifications(config, { fetchImpl: hang, now: () => now, leaseMs: 60_000 });
    await new Promise((r) => setTimeout(r, 50));
    const f = fakeFetch([200]);
    // Another runner during the lease: skips it.
    assert.equal(
      (await deliverDueNotifications(config, { fetchImpl: f.impl, now: () => now })).attempted,
      0,
    );
    // After the lease expires: resends with the same key.
    now += 61_000;
    const later = await deliverDueNotifications(config, { fetchImpl: f.impl, now: () => now });
    assert.equal(later.delivered, 1);
    assert.equal(f.calls[0].headers["idempotency-key"], keys[0]);
  });

  it("concurrent drains send a due record exactly once", async () => {
    await saveSettings(dataDir, { webhook: { url: HOOK } });
    const config = notifyTestConfig(dataDir);
    await enqueueJobTransition(
      config,
      await makeJob(dataDir, "job4", "approved", { lastVerdict: "APPROVE" }),
    );
    const f = fakeFetch([200]);
    await Promise.all(
      [1, 2, 3, 4].map(() => deliverDueNotifications(config, { fetchImpl: f.impl })),
    );
    assert.equal(f.calls.length, 1);
  });

  it("retries 5xx with backoff until delivered", async () => {
    await saveSettings(dataDir, { webhook: { url: HOOK } });
    const config = notifyTestConfig(dataDir);
    await enqueueJobTransition(config, await makeJob(dataDir, "job5", "failed"));
    let now = Date.now();
    const f = fakeFetch([503, new TypeError("fetch failed"), 200]);
    const o = { fetchImpl: f.impl, now: () => now, random: () => 1 };
    await deliverDueNotifications(config, o);
    let [v] = (await notificationsByJob(dataDir)).get("job5")!;
    assert.equal(v.status, "pending");
    assert.equal(v.attempts, 1);
    assert.equal(v.lastStatusCode, 503);
    assert.equal(Date.parse(v.nextAttemptAt!) - now, 5_000);
    // Not due yet: nothing sent.
    assert.equal((await deliverDueNotifications(config, o)).attempted, 0);
    now += 5_000;
    await deliverDueNotifications(config, o);
    [v] = (await notificationsByJob(dataDir)).get("job5")!;
    assert.equal(v.attempts, 2);
    assert.equal(Date.parse(v.nextAttemptAt!) - now, 10_000);
    now += 10_000;
    await deliverDueNotifications(config, o);
    [v] = (await notificationsByJob(dataDir)).get("job5")!;
    assert.equal(v.status, "delivered");
    assert.equal(v.attempts, 3);
    assert.equal(f.calls.length, 3);
    assert.ok(new Set(f.calls.map((c) => c.headers["idempotency-key"])).size === 1);
    assert.match(
      await readFile(jobLogFile(dataDir, "job5"), "utf8"),
      /webhook delivered job5:failed:5 \(attempt 3\)/,
    );
  });

  it("does not retry a 4xx; marks it failed and falls back to email when configured", async () => {
    await saveSettings(dataDir, {
      webhook: { url: HOOK },
      notify: { enabled: true, recipient: "brett@example.com" },
      notifyEvents: { onFailed: false },
    });
    const config = notifyTestConfig(dataDir, { resendApiKey: "re_test_key" });
    await enqueueJobTransition(config, await makeJob(dataDir, "job6", "failed"));
    const f = fakeFetch([404, 200]);
    await deliverDueNotifications(config, { fetchImpl: f.impl });
    const views = (await notificationsByJob(dataDir)).get("job6")!;
    assert.equal(views[0].channel, "webhook");
    assert.equal(views[0].status, "failed");
    assert.equal(views[0].attempts, 1);
    assert.equal(views[1].channel, "email_fallback");
    // Fallback was due immediately and went out in the same pass, with an idempotency key.
    assert.equal(views[1].status, "delivered");
    assert.equal(f.calls[1].url, "https://api.resend.com/emails");
    assert.equal(f.calls[1].headers["idempotency-key"], "job6:failed:5:email_fallback");
    assert.match(JSON.parse(f.calls[1].body).subject, /Webhook delivery FAILED/);
  });

  it("gives up after the retry window, then falls back to email", async () => {
    await saveSettings(dataDir, {
      webhook: { url: HOOK },
      notify: { enabled: true, recipient: "brett@example.com" },
    });
    const config = notifyTestConfig(dataDir, { resendApiKey: "re_test_key" });
    let now = Date.now();
    const timing = { now: () => now, random: () => 1, retryWindowMs: 60_000 };
    await enqueueJobTransition(config, await makeJob(dataDir, "job7", "stuck"), timing);
    const webhookOnly = fakeFetch([500]);
    for (let i = 0; i < 20; i += 1) {
      await deliverDueNotifications(config, {
        ...timing,
        fetchImpl: async (u, init) => {
          if (String(u).includes("resend")) return new Response("{}", { status: 200 });
          return webhookOnly.impl(u, init);
        },
      });
      now += 30_000;
    }
    const views = (await notificationsByJob(dataDir)).get("job7")!;
    const hook = views.find((v) => v.channel === "webhook")!;
    assert.equal(hook.status, "failed");
    assert.ok(hook.attempts >= 3 && hook.attempts <= 5, String(hook.attempts));
    assert.equal(views.find((v) => v.channel === "email_fallback")?.status, "delivered");
    // Regular stuck email also went out (email channel for the event itself).
    assert.equal(views.find((v) => v.channel === "email")?.status, "delivered");
  });

  it("per-job notify overrides the default, honors its events filter, and false disables", async () => {
    await saveSettings(dataDir, { webhook: { url: HOOK } });
    const config = notifyTestConfig(dataDir);
    const own = await makeJob(dataDir, "own", "failed", {
      input: {
        repoPath: "/r",
        branch: "b",
        promptFile: "/p",
        notify: { url: "https://bot.example/wake", events: ["failed"], headers: { "X-Key": "k" } },
      },
    });
    const filtered = await makeJob(dataDir, "filt", "approved", {
      input: { ...own.input },
    });
    const off = await makeJob(dataDir, "off", "failed", {
      input: { repoPath: "/r", branch: "b", promptFile: "/p", notify: false },
    });
    const r1 = await enqueueJobTransition(config, own);
    const r2 = await enqueueJobTransition(config, filtered);
    const r3 = await enqueueJobTransition(config, off);
    assert.equal(r1.record?.deliveries[0].target?.url, "https://bot.example/wake");
    assert.equal(r2.record?.deliveries.length, 0);
    assert.match(r2.record?.skipped ?? "", /no webhook/);
    assert.equal(r3.record?.deliveries.length, 0);
    const f = fakeFetch([200]);
    await deliverDueNotifications(config, { fetchImpl: f.impl });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].headers["x-key"], "k");
  });

  it("API views never expose secrets, headers or query strings", async () => {
    await saveSettings(dataDir, {
      webhook: { url: HOOK, secret: SECRET, headers: { "X-Key": "hidden-value" } },
    });
    const config = notifyTestConfig(dataDir);
    await enqueueJobTransition(config, await makeJob(dataDir, "job8", "failed"));
    const views = (await notificationsByJob(dataDir)).get("job8")!;
    const text = JSON.stringify(views);
    assert.doesNotMatch(text, /s3cret|hidden-value|key=abc/);
    assert.equal(views[0].target, "https://hooks.example/runner?…");
  });

  it("emits all six event types end to end", async () => {
    await saveSettings(dataDir, { webhook: { url: HOOK } });
    const config = notifyTestConfig(dataDir);
    const stages: [JobStage, string | null][] = [
      ["changes_remaining", null],
      ["failed", "x"],
      ["stuck", "Watchdog exhausted (build)"],
      ["interrupted", "Interrupted (worker_exit)"],
      ["stopped", null],
      ["approved", null],
    ];
    for (const [i, [stage, error]] of stages.entries()) {
      await enqueueJobTransition(config, await makeJob(dataDir, `e${i}`, stage, { error }));
    }
    const f = fakeFetch([200]);
    await deliverDueNotifications(config, { fetchImpl: f.impl });
    const events = f.calls.map((c) => JSON.parse(c.body).event).sort();
    assert.deepEqual(events, [
      "approved",
      "changes_remaining",
      "failed",
      "interrupted",
      "stopped",
      "stuck",
    ]);
    const stuck = f.calls.map((c) => JSON.parse(c.body)).find((b) => b.event === "stuck");
    assert.equal(stuck.watchdog, true);
    assert.equal(stuck.attention, true);
  });

  it("dry-run jobs are recorded but never sent", async () => {
    await saveSettings(dataDir, { webhook: { url: HOOK } });
    const config = notifyTestConfig(dataDir);
    const r = await enqueueJobTransition(
      config,
      await makeJob(dataDir, "dry", "approved", { dryRun: true }),
    );
    assert.equal(r.record?.deliveries.length, 0);
  });
});

describe("missed transitions while the runner was down (#277)", () => {
  let dataDir = "";
  beforeEach(async () => {
    dataDir = await tempDataDir();
    await saveSettings(dataDir, { webhook: { url: HOOK } });
  });

  it("back-fills recent unrecorded transitions once; skips old and legacy jobs", async () => {
    const config = notifyTestConfig(dataDir);
    const now = Date.now();
    const recent = await makeJob(dataDir, "recent", "interrupted", {
      error: "Interrupted (worker_exit)",
    });
    const old = await makeJob(dataDir, "old", "failed", {
      stageChangedAt: new Date(now - RECONCILE_LOOKBACK_MS - 1000).toISOString(),
    });
    const legacy = await makeJob(dataDir, "legacy", "failed", {
      stageSeq: undefined,
      stageChangedAt: undefined,
    });
    const active = await makeJob(dataDir, "active", "fixing");
    const created = await reconcileJobTransitions(config, [recent, old, legacy, active]);
    assert.deepEqual(
      created.map((r) => r.idempotencyKey),
      ["recent:interrupted:5"],
    );
    assert.equal((await reconcileJobTransitions(config, [recent, old, legacy, active])).length, 0);
  });

  it("does not re-fire a transition the worker already recorded", async () => {
    const config = notifyTestConfig(dataDir);
    const job = await makeJob(dataDir, "w", "approved");
    await enqueueJobTransition(config, job);
    assert.equal((await reconcileJobTransitions(config, [job])).length, 0);
  });

  it("prunes only settled records past retention", async () => {
    const config = notifyTestConfig(dataDir);
    const t0 = Date.now();
    await enqueueJobTransition(config, await makeJob(dataDir, "p1", "approved"), { now: () => t0 });
    const f = fakeFetch([200]);
    await deliverDueNotifications(config, { fetchImpl: f.impl });
    await saveSettings(dataDir, { webhook: { url: HOOK } });
    await enqueueJobTransition(config, await makeJob(dataDir, "p2", "failed"), { now: () => t0 });
    assert.equal(await pruneOutbox(dataDir, t0 + 1000), 0);
    assert.equal(await pruneOutbox(dataDir, t0 + OUTBOX_RETENTION_MS + 1000), 1);
    const left = await listOutboxRecords(dataDir);
    assert.deepEqual(
      left.map((r) => r.jobId),
      ["p2"],
    );
  });
});
