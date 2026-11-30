import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { RunnerEngine } from "./engine.js";
import { startHttpServer } from "./server.js";
import { bindRunnerHttpServer } from "./http-bind.js";
import { handleRunnerTool } from "./mcp-handlers.js";
import { normalizeStartJobArgs, parseSettingsPatch } from "./settings-validation.js";
import { loadSettings, saveSettings, toPublicSettings } from "./settings.js";
import { jobFile } from "./paths.js";
import { loadJob, saveJob } from "./store.js";
import { markJobInterrupted } from "./job-interrupted.js";
import { verifyWebhookSignature } from "./notify-delivery.js";
import { MASKED_VALUE } from "./notify-config.js";
import { makeJob, notifyTestConfig, tempDataDir } from "./notify-test-fixtures.js";
import { runJobLoop } from "./job-runner.js";
import { JobControl } from "./job-control.js";
import { listOutboxRecords } from "./notify-outbox.js";
import { AgentRunner, type AgentDriverRunResult } from "./agent.js";
import { createJob } from "./store.js";

const execFileAsync = promisify(execFile);
const SECRET = "s3cret-s3cret-s3cret";

type Hit = { headers: http.IncomingHttpHeaders; body: string };

/** Local webhook receiver. */
async function receiver(
  status = 200,
): Promise<{ url: string; hits: Hit[]; close: () => Promise<void> }> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      hits.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.statusCode = status;
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    hits,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("start_job notify / checkpointPolicy validation (#277)", () => {
  const base = { branch: "feat/x", dryRun: true };
  it("accepts object, URL string, callbackUrl and false", () => {
    assert.deepEqual(
      normalizeStartJobArgs({
        ...base,
        notify: {
          url: "https://h.example/x",
          secret: SECRET,
          events: ["failed", "failed", "stuck"],
          headers: { "X-Key": "k" },
        },
      }).notify,
      {
        url: "https://h.example/x",
        secret: SECRET,
        events: ["failed", "stuck"],
        headers: { "X-Key": "k" },
      },
    );
    assert.deepEqual(normalizeStartJobArgs({ ...base, notify: "https://h.example/x" }).notify, {
      url: "https://h.example/x",
    });
    assert.deepEqual(
      normalizeStartJobArgs({ ...base, callbackUrl: "https://h.example/y" }).notify,
      { url: "https://h.example/y" },
    );
    assert.equal(normalizeStartJobArgs({ ...base, notify: false }).notify, false);
    assert.equal(normalizeStartJobArgs({ ...base }).notify, undefined);
  });

  it("rejects bad notify input", () => {
    const bad: [unknown, RegExp][] = [
      [{ url: "ftp://x" }, /http\(s\) URL/],
      [{ url: "https://u:p@h.example" }, /credentials/],
      [{ url: "https://h.example", secret: "short" }, /16-512/],
      [{ url: "https://h.example", events: ["nope"] }, /events entries/],
      [{ url: "https://h.example", events: [] }, /non-empty/],
      [{ url: "https://h.example", headers: { "Content-Type": "x" } }, /reserved/],
      [{ url: "https://h.example", headers: { "X-PRGenie-Event": "x" } }, /reserved/],
      [{ url: "https://h.example", foo: 1 }, /notify.foo is not supported/],
      [42, /notify must be/],
    ];
    for (const [notify, re] of bad) {
      assert.throws(() => normalizeStartJobArgs({ ...base, notify }), re, JSON.stringify(notify));
    }
    assert.throws(
      () =>
        normalizeStartJobArgs({
          ...base,
          notify: "https://a.example",
          callbackUrl: "https://b.example",
        }),
      /either notify or callbackUrl/,
    );
  });

  it("accepts checkpointPolicy shorthand and bounded object; rejects out-of-range", () => {
    assert.deepEqual(
      normalizeStartJobArgs({ ...base, checkpointPolicy: "auto" }).checkpointPolicy,
      { mode: "auto" },
    );
    assert.deepEqual(
      normalizeStartJobArgs({
        ...base,
        checkpointPolicy: { mode: "auto", autoExtraRounds: 3, maxTotalRounds: 6 },
      }).checkpointPolicy,
      { mode: "auto", autoExtraRounds: 3, maxTotalRounds: 6 },
    );
    assert.throws(
      () => normalizeStartJobArgs({ ...base, checkpointPolicy: { maxTotalRounds: 11 } }),
      /1–10/,
    );
    assert.throws(
      () => normalizeStartJobArgs({ ...base, checkpointPolicy: { autoContinueAfterMs: 5 } }),
      /autoContinueAfterMs/,
    );
    assert.throws(
      () => normalizeStartJobArgs({ ...base, checkpointPolicy: "sometimes" }),
      /"wait", "auto"/,
    );
  });
});

describe("runner webhook + checkpoint settings (#277)", () => {
  let dataDir = "";
  beforeEach(async () => {
    dataDir = await tempDataDir();
  });

  it("validates the webhook patch", () => {
    assert.deepEqual(parseSettingsPatch({ webhook: { url: "", secret: null } }).webhook, {
      url: null,
      secret: null,
    });
    assert.deepEqual(
      parseSettingsPatch({ webhook: { secret: "••••••••" } }).webhook,
      {},
      "masked placeholder keeps",
    );
    assert.throws(() => parseSettingsPatch({ webhook: { url: "nope" } }), /webhook.url/);
    assert.throws(() => parseSettingsPatch({ webhook: { events: ["x"] } }), /webhook.events/);
    assert.throws(() => parseSettingsPatch({ webhook: { bogus: 1 } }), /webhook.bogus/);
    assert.throws(
      () => parseSettingsPatch({ checkpointPolicy: { maxReminders: 99 } }),
      /maxReminders/,
    );
    assert.deepEqual(parseSettingsPatch({ notifyEvents: { onStopped: true } }).notifyEvents, {
      onStopped: true,
    });
  });

  it("persists the secret, keeps it on partial patches, and never returns it", async () => {
    await saveSettings(
      dataDir,
      parseSettingsPatch({
        webhook: { url: "https://h.example/x", secret: SECRET, headers: { "X-Key": "kv" } },
      }),
    );
    await saveSettings(
      dataDir,
      parseSettingsPatch({ webhook: { events: ["failed"], secret: "••••" } }),
    );
    const s = await loadSettings(dataDir);
    assert.equal(s.webhook.secret, SECRET);
    assert.deepEqual(s.webhook.events, ["failed"]);
    const pub = toPublicSettings(notifyTestConfig(dataDir), s);
    assert.deepEqual(pub.webhook, {
      url: "https://h.example/x",
      events: ["failed"],
      hasSecret: true,
      headerNames: ["X-Key"],
    });
    assert.doesNotMatch(JSON.stringify(pub), /s3cret|"kv"/);
    assert.deepEqual(s.checkpointPolicy.mode, "wait");
    assert.equal(s.notifyEvents.onInterrupted, true);
    assert.equal(s.notifyEvents.onStopped, false);
  });
});

describe("stage transition numbering (#277)", () => {
  it("bumps stageSeq on each persisted stage change only", async () => {
    const dataDir = await tempDataDir();
    const job = await makeJob(dataDir, "seq", "building", {
      stageSeq: undefined,
      stageChangedAt: undefined,
    });
    await saveJob(dataDir, job);
    assert.equal((await loadJob(dataDir, "seq"))!.stageSeq, 0);
    await saveJob(dataDir, job);
    assert.equal((await loadJob(dataDir, "seq"))!.stageSeq, 0, "same stage: no bump");
    const stale = { ...(await loadJob(dataDir, "seq"))! };
    job.stage = "reviewing";
    await saveJob(dataDir, job);
    job.stage = "changes_remaining";
    await saveJob(dataDir, job);
    const disk = (await loadJob(dataDir, "seq"))!;
    assert.equal(disk.stageSeq, 2);
    assert.ok(disk.stageChangedAt);
    // A stale same-stage writer cannot roll the counter back.
    stale.stage = "changes_remaining";
    await saveJob(dataDir, stale);
    assert.equal((await loadJob(dataDir, "seq"))!.stageSeq, 2);
  });
});

describe("HTTP / MCP plumbing (#277)", () => {
  let dataDir = "";
  let port = 0;
  let server: ReturnType<typeof startHttpServer> | null = null;
  let engine: RunnerEngine | null = null;
  const TOKEN = "t";

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "lr-notify-http-"));
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
    port = (probe.address() as { port: number }).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const config = { ...notifyTestConfig(dataDir), port, dryRun: true };
    engine = new RunnerEngine(config, { notify: false });
    server = startHttpServer(config, engine);
    await bindRunnerHttpServer(server, "127.0.0.1", port);
  });
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  });

  async function req(method: string, p: string, body?: unknown) {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: res.status,
      json: (await res.json().catch(() => ({}))) as Record<string, unknown>,
    };
  }

  it("POST /api/jobs and MCP start_job persist notify + checkpointPolicy and mask secrets", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "lr-notify-repo-"));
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
    const notify = {
      url: "https://bot.example/wake?key=abc",
      secret: SECRET,
      headers: { "X-Key": "kv" },
    };
    const http1 = await req("POST", "/api/jobs", {
      repoPath: repo,
      branch: "feat/n1",
      promptFile: path.join(repo, "p.md"),
      dryRun: true,
      notify,
      checkpointPolicy: "auto",
    });
    assert.equal(http1.status, 201, JSON.stringify(http1.json));
    const id1 = String(http1.json.id);
    const mcp = (await handleRunnerTool(engine!, "start_job", {
      repoPath: repo,
      branch: "feat/n2",
      promptFile: path.join(repo, "p.md"),
      dryRun: true,
      callbackUrl: "https://bot.example/other",
    })) as { id: string; input: { notify: unknown } };
    assert.deepEqual(mcp.input.notify, { url: "https://bot.example/other" });
    const disk = JSON.parse(await readFile(jobFile(dataDir, id1), "utf8"));
    assert.equal(disk.input.notify.secret, SECRET, "stored for signing");
    assert.equal(disk.input.checkpointPolicy.mode, "auto");
    const view = await req("GET", `/api/jobs/${id1}`);
    const viewNotify = (view.json.input as { notify: Record<string, unknown> }).notify;
    assert.equal(viewNotify.secret, MASKED_VALUE);
    assert.deepEqual(viewNotify.headers, { "X-Key": MASKED_VALUE });
    assert.doesNotMatch(JSON.stringify(view.json), /s3cret|"kv"/);
    const list = await req("GET", "/api/jobs?includeFinished=1");
    assert.doesNotMatch(JSON.stringify(list.json), /s3cret|"kv"/);
    assert.equal(
      (
        await req("POST", "/api/jobs", {
          branch: "feat/bad",
          dryRun: true,
          notify: { url: "nope" },
        })
      ).status,
      400,
    );
  });

  it("POST /api/notify/test sends one signed test event; MCP test_notify too", async () => {
    const rx = await receiver();
    try {
      const res = await req("POST", "/api/notify/test", { url: rx.url, secret: SECRET });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.signed, true);
      const body = JSON.parse(rx.hits[0].body);
      assert.equal(body.test, true);
      assert.equal(body.event, "changes_remaining");
      assert.ok(
        verifyWebhookSignature(
          SECRET,
          String(rx.hits[0].headers["x-prgenie-signature"]),
          rx.hits[0].body,
        ),
      );
      assert.equal(
        (await req("POST", "/api/notify/test", {})).status,
        400,
        "no default configured",
      );
      await saveSettings(dataDir, { webhook: { url: rx.url } });
      const viaMcp = (await handleRunnerTool(engine!, "test_notify", {})) as { ok: boolean };
      assert.equal(viaMcp.ok, true);
      assert.equal(rx.hits.length, 2);
    } finally {
      await rx.close();
    }
  });

  it("reports a failing test target instead of throwing", async () => {
    const rx = await receiver(500);
    try {
      const res = await req("POST", "/api/notify/test", { url: rx.url });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, false);
      assert.match(String(res.json.error), /HTTP 500/);
    } finally {
      await rx.close();
    }
  });
});

describe("NotifyService on a runner engine (#277)", () => {
  it("on startup emits transitions that happened while the runner was down, including dead workers", async () => {
    const dataDir = await tempDataDir();
    const rx = await receiver();
    const config = notifyTestConfig(dataDir);
    let engine: RunnerEngine | null = null;
    try {
      await saveSettings(dataDir, { webhook: { url: rx.url, secret: SECRET } });
      // Failed while down.
      await saveJob(
        dataDir,
        await makeJob(dataDir, "down1", "failed", { error: "boom", stageSeq: 3 }),
      );
      // Active job whose worker died while down: init marks it interrupted.
      const dead = await makeJob(dataDir, "down2", "building", {
        worker: { pid: 999_999_9, hostname: os.hostname(), startedAt: new Date().toISOString() },
      });
      await saveJob(dataDir, dead);
      engine = new RunnerEngine(config, { watchCi: false, notify: { pollMs: 50, scanMs: 100 } });
      await engine.init();
      await waitFor(() => rx.hits.length >= 2);
      const events = rx.hits
        .map((h) => JSON.parse(h.body))
        .map((b) => `${b.jobId}:${b.event}`)
        .sort();
      assert.deepEqual(events, ["down1:failed", "down2:interrupted"]);
      // No duplicates on later scans.
      await engine.notifier!.scan();
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(rx.hits.length, 2);
      const view = await engine.get("down1");
      assert.equal(view?.notifyStatus, "delivered");
      assert.equal(view?.notifications?.[0].status, "delivered");
    } finally {
      engine?.stopBackground();
      await rx.close();
    }
  });

  it("a worker killed by the supervisor watchdog notifies as stuck (watchdog: true)", async () => {
    const dataDir = await tempDataDir();
    const rx = await receiver();
    const config = notifyTestConfig(dataDir);
    let engine: RunnerEngine | null = null;
    try {
      await saveSettings(dataDir, { webhook: { url: rx.url } });
      await saveJob(dataDir, await makeJob(dataDir, "wd", "reviewing"));
      engine = new RunnerEngine(config, { watchCi: false, notify: { pollMs: 50, scanMs: 60_000 } });
      await engine.notifier!.start();
      await markJobInterrupted(
        config,
        "wd",
        "worker_watchdog",
        "reviewing exceeded watchdog budget",
      );
      engine.emitJobsChanged();
      await waitFor(() => rx.hits.length >= 1);
      const body = JSON.parse(rx.hits[0].body);
      assert.equal(body.event, "stuck");
      assert.equal(body.stage, "interrupted");
      assert.equal(body.watchdog, true);
      assert.match(body.reason, /worker_watchdog/);
    } finally {
      engine?.stopBackground();
      await rx.close();
    }
  });
});

class ApproveRunner extends AgentRunner {
  private calls = 0;
  override async run(): Promise<AgentDriverRunResult> {
    this.calls += 1;
    this.emit("line", '{"type":"assistant","message":{}}');
    return { code: 0, output: this.calls > 1 ? "VERDICT: APPROVE\n" : "built\n" };
  }
  override kill(): void {}
}

describe("job loop hooks (#277)", () => {
  it("a failed job POSTs its event immediately from the job process", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    await saveSettings(dataDir, { webhook: { url: "https://hooks.example/x" } });
    const job = await makeJob(dataDir, "jl1", "building", {
      stageSeq: undefined,
      stageChangedAt: undefined,
    });
    await saveJob(dataDir, job);
    const sent: string[] = [];
    await runJobLoop(config, job, JobControl.fromPersisted(job), {
      agentRunner: new ApproveRunner(),
      ghIdentity: async () => ({ kind: "failed", error: "GitHub access check failed" }),
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        sent.push(String(init?.body));
        return new Response("", { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(job.stage, "failed");
    assert.equal(sent.length, 1);
    const body = JSON.parse(sent[0]);
    assert.equal(body.event, "failed");
    assert.equal(body.idempotencyKey, "jl1:failed:1");
    assert.match(body.reason, /GitHub access check failed/);
  });

  it("a dry-run loop records rounds and its terminal transition (never sent)", async () => {
    const dataDir = await tempDataDir();
    const repo = await mkdtemp(path.join(os.tmpdir(), "lr-notify-loop-"));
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
    const config = { ...notifyTestConfig(dataDir), dryRun: true };
    await saveSettings(dataDir, {
      webhook: { url: "https://hooks.example/x" },
      watchdog: { inactivityMs: 300_000, stageCapMs: 300_000, recoveryAttempts: 0 },
    });
    const job = await createJob(
      dataDir,
      {
        repoPath: repo,
        branch: "feat/loop",
        promptFile: path.join(repo, "p.md"),
        maxRounds: 1,
        dryRun: true,
      },
      { model: "composer-2.5", dryRun: true, config },
    );
    job.prUrl = "https://github.com/o/r/pull/1";
    job.prNumber = 1;
    job.worktreePath = repo;
    await runJobLoop(config, job, JobControl.fromPersisted(job), {
      agentRunner: new ApproveRunner(),
      ghIdentity: async () => ({ kind: "none" }),
    });
    assert.equal(job.stage, "approved");
    assert.equal(job.roundHistory?.length, 1);
    assert.equal(job.roundHistory?.[0].verdict, "APPROVE");
    const recs = await listOutboxRecords(dataDir);
    assert.equal(recs.length, 1);
    assert.equal(recs[0].event, "approved");
    assert.equal(recs[0].skipped, "dry run");
  });
});
