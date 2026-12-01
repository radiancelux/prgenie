/**
 * Durable job notify outbox (#277).
 *
 * Each attention/terminal stage transition becomes one JSON record under
 * `$PRGENIE_RUNNER_DATA_DIR/notify-outbox/`, written (fsync + rename) before anything is sent. The
 * record is keyed `jobId:event:stageSeq`, so a transition is recorded once no matter which
 * process (job worker, `serve`, stdio MCP) notices it, and a restart resumes pending sends from
 * disk. Every process may deliver; a short lease taken under the outbox lock keeps two from
 * sending the same record at once, and the idempotency key lets receivers drop the rare repeat
 * after a crash mid-send.
 */
import { buildBudgetInfo, fmtTokenCount, notifyTokens } from "./token-budget.js";
import { notifyLocalReview } from "./local-review.js";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RunnerConfig } from "./config.js";
import { redactSecrets } from "./http-request.js";
import { readUtf8WithRetry, writeJsonFile } from "./json-file.js";
import { runnerListenUrls } from "./listen-urls.js";
import { displayNotifyUrl, JOB_NOTIFY_EVENTS } from "./notify-config.js";
import {
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  DEFAULT_BACKOFF,
  nextRetryDelayMs,
  postWebhook,
  type AttemptResult,
  type BackoffPolicy,
  type JobNotifyPayload,
  type NotifyTarget,
} from "./notify-delivery.js";
import { resolveNotifyRecipient } from "./notify-settings.js";
import { jobLogFile } from "./paths.js";
import { sendResendEmail, type FetchFn } from "./resend.js";
import { loadSettings, type NotifyEventSettings, type RunnerSettings } from "./settings.js";
import { withStoreLock } from "./store-lock.js";
import type { JobNotifyEvent, JobRecord } from "./types.js";
import { runnerCliVersion } from "./version.js";
import {
  buildCheckpointInfo,
  decideCheckpointAction,
  type CheckpointState,
} from "./job-checkpoint.js";
import { resolveCheckpointPolicy } from "./notify-config.js";

export type NotifyChannel = "webhook" | "email" | "email_fallback";
export type DeliveryStatus = "pending" | "delivered" | "failed";

export type OutboxDelivery = {
  channel: NotifyChannel;
  status: DeliveryStatus;
  attempts: number;
  createdAt: string;
  /** Next send time while pending; null once settled. */
  nextAttemptAt: string | null;
  /** Retries stop after this (the retry window). */
  giveUpAt: string;
  lastAttemptAt: string | null;
  lastStatusCode: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  failedAt: string | null;
  /** Webhook only. Holds the secret and headers: never returned by the API. */
  target?: NotifyTarget & { source: "job" | "settings" };
};

export type OutboxRecord = {
  version: 1;
  idempotencyKey: string;
  jobId: string;
  event: JobNotifyEvent;
  stageSeq: number;
  createdAt: string;
  payload: JobNotifyPayload;
  deliveries: OutboxDelivery[];
  /** Set when no channel applied; the record still marks the transition as handled. */
  skipped?: string;
  lease?: { owner: string; until: string } | null;
  /** Checkpoint runtime state (round-cap records only). */
  checkpoint?: CheckpointState;
  /** Set on reminder records: the checkpoint record they re-notify. */
  reminderOf?: string;
};

/** API / dashboard view of one delivery (no secrets, no payload). */
export type JobNotificationView = {
  idempotencyKey: string;
  event: JobNotifyEvent;
  stageSeq: number;
  createdAt: string;
  channel: NotifyChannel;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  lastStatusCode: number | null;
  deliveredAt: string | null;
  failedAt: string | null;
  /** Webhook origin + path (query hidden). */
  target: string | null;
};

export type NotifyTiming = {
  now?: () => number;
  random?: () => number;
  backoff?: BackoffPolicy;
  /** Retry window per delivery (default 24h). */
  retryWindowMs?: number;
  attemptTimeoutMs?: number;
  leaseMs?: number;
};

export const DEFAULT_RETRY_WINDOW_MS = 24 * 60 * 60_000;
const DEFAULT_LEASE_MS = 2 * 60_000;
/** Transitions older than this are not back-filled on startup. */
export const RECONCILE_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
/** Settled records are kept this long (longer than the lookback, so nothing re-fires). */
export const OUTBOX_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** Unique per claim, so two drains in one process cannot both hold a record. */
function leaseOwner(): string {
  return `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

export function outboxDir(dataDir: string): string {
  return path.join(dataDir, "notify-outbox");
}

function recordFile(
  dataDir: string,
  jobId: string,
  event: string,
  seq: number,
  suffix = "",
): string {
  return path.join(outboxDir(dataDir), `${jobId}--${event}--${seq}${suffix}.json`);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

async function readRecord(file: string): Promise<OutboxRecord | null> {
  const raw = await readUtf8WithRetry(file);
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw) as OutboxRecord;
    return rec && rec.version === 1 && Array.isArray(rec.deliveries) ? rec : null;
  } catch {
    return null;
  }
}

async function listRecordFiles(dataDir: string): Promise<string[]> {
  try {
    const names = await readdir(outboxDir(dataDir));
    return names
      .filter((n) => n.endsWith(".json") && !n.startsWith("."))
      .map((n) => path.join(outboxDir(dataDir), n));
  } catch {
    return [];
  }
}

function withOutboxLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  return withStoreLock(outboxDir(dataDir), fn);
}

async function jobLog(dataDir: string, jobId: string, line: string): Promise<void> {
  await appendFile(jobLogFile(dataDir, jobId), `${line}\n`, "utf8").catch(() => undefined);
}

// ── event + payload ─────────────────────────────────────────────────────────

export type JobNotifyEventInfo = { event: JobNotifyEvent; watchdog: boolean; reason: string };

function firstLine(text: string | null | undefined, max = 300): string {
  const line = (text ?? "").split("\n").find((l) => l.trim()) ?? "";
  return redactSecrets(line.trim()).slice(0, max);
}

/** Which notify event a job's current stage is, or null for active / non-notify stages. */
export function notifyEventForJob(job: JobRecord): JobNotifyEventInfo | null {
  const err = firstLine(job.error);
  const watchdogText = /watchdog/i.test(job.error ?? "");
  switch (job.stage) {
    case "approved":
      return {
        event: "approved",
        watchdog: false,
        reason: job.prUrl ? "Reviewer approved" : "Finished (no PR expected)",
      };
    case "changes_remaining":
      return {
        event: "changes_remaining",
        watchdog: false,
        reason: `Round cap reached (${job.reviewRound}/${job.maxRounds}) with VERDICT: CHANGES; continue_job to add rounds or review the PR`,
      };
    case "budget_exceeded": {
      const b = job.budgetPause;
      const used = fmtTokenCount(b?.used ?? job.tokenUsage?.total ?? 0);
      const budget = fmtTokenCount(b?.budget ?? job.tokenBudget ?? 0);
      return {
        event: "budget_exceeded",
        watchdog: false,
        reason: `Token budget reached (${used}/${budget} tokens) after ${b?.after ?? "a stage"}; continue_job with a higher tokenBudget to resume`,
      };
    }
    case "failed":
      return { event: "failed", watchdog: watchdogText, reason: err || "Job failed" };
    case "stuck":
      return { event: "stuck", watchdog: watchdogText, reason: err || "Job is stuck" };
    case "stopped":
      return { event: "stopped", watchdog: false, reason: err || "Stopped on request" };
    case "interrupted":
      // The worker supervisor killed a stalled worker: that is a watchdog stall, reported as stuck.
      if (/worker_watchdog/.test(job.error ?? "")) {
        return { event: "stuck", watchdog: true, reason: err || "Worker watchdog stopped a stall" };
      }
      return { event: "interrupted", watchdog: false, reason: err || "Worker exited" };
    default:
      return null;
  }
}

const EVENT_HEADLINE: Record<JobNotifyEvent, string> = {
  approved: "Approved",
  changes_remaining: "Round cap reached with changes remaining",
  budget_exceeded: "Token budget reached",
  failed: "Job failed",
  stuck: "Job stuck",
  stopped: "Job stopped",
  interrupted: "Job interrupted",
};

function repoForJob(job: JobRecord): string {
  const m = job.prUrl?.match(/github\.com\/([^/]+\/[^/]+)\/pull\//);
  return m?.[1] ?? job.repoSlug;
}

export function dashboardUrlForJob(config: RunnerConfig, jobId: string): string {
  const base = runnerListenUrls(config.host, config.port)[0] ?? "http://127.0.0.1:9473/";
  return `${base}?job=${encodeURIComponent(jobId)}`;
}

export function buildJobNotifyPayload(
  config: RunnerConfig,
  job: JobRecord,
  info: JobNotifyEventInfo,
  opts: { test?: boolean; nowIso?: string; settings?: RunnerSettings } = {},
): JobNotifyPayload {
  const seq = job.stageSeq ?? 0;
  const branch = job.input.branch;
  const rounds = { used: job.reviewRound, max: job.maxRounds };
  const pr = job.prUrl ? ` ${job.prUrl}` : "";
  const occurredAt = job.stageChangedAt ?? job.updatedAt ?? opts.nowIso ?? new Date().toISOString();
  const checkpoint =
    info.event === "changes_remaining"
      ? buildCheckpointInfo(
          job,
          resolveCheckpointPolicy(opts.settings?.checkpointPolicy, job.input.checkpointPolicy),
          Date.parse(occurredAt),
        )
      : undefined;
  const budget = info.event === "budget_exceeded" ? buildBudgetInfo(job) : undefined;
  const tokens = job.tokenUsage || job.tokenBudget ? notifyTokens(job) : undefined;
  const localReview = job.roundHistory ? notifyLocalReview(job) : null;
  let tail = info.reason;
  if (budget) {
    tail = `${info.reason}. Continue with continue_job ${JSON.stringify(budget.continue.args)}.`;
  }
  if (checkpoint) {
    tail = checkpoint.autoContinueAt
      ? `Checkpoint: auto-continue +${checkpoint.suggestedExtraRounds} at ${checkpoint.autoContinueAt} unless someone continues first.`
      : `Checkpoint waiting: ${checkpoint.waitReason}.`;
    if (checkpoint.continue) {
      tail += ` Continue with continue_job ${JSON.stringify(checkpoint.continue.args)}.`;
    }
  }
  return {
    version: 1,
    test: Boolean(opts.test),
    event: info.event,
    idempotencyKey: `${job.id}:${info.event}:${seq}`,
    jobId: job.id,
    title: job.title,
    repo: repoForJob(job),
    branch,
    prUrl: job.prUrl,
    prNumber: job.prNumber,
    stage: job.stage,
    stageSeq: seq,
    verdict: job.lastVerdict,
    rounds,
    reason: info.reason,
    attention: info.event !== "approved",
    watchdog: info.watchdog,
    dashboardUrl: dashboardUrlForJob(config, job.id),
    occurredAt,
    text: `${opts.test ? "[TEST] " : ""}PR Genie: ${EVENT_HEADLINE[info.event]} — ${repoForJob(job)} ${branch} (round ${rounds.used}/${rounds.max}).${pr} ${tail}`.trim(),
    runner: { name: "prgenie-local-runner", version: runnerCliVersion() },
    ...(checkpoint ? { checkpoint } : {}),
    ...(budget ? { budget } : {}),
    ...(tokens ? { tokens } : {}),
    ...(localReview ? { localReview } : {}),
  };
}

// ── targets ─────────────────────────────────────────────────────────────────

export function resolveWebhookTarget(
  job: JobRecord,
  settings: RunnerSettings,
  event: JobNotifyEvent,
): OutboxDelivery["target"] | null {
  const own = job.input.notify;
  if (own === false) return null;
  if (own?.url) {
    const events = own.events?.length ? own.events : JOB_NOTIFY_EVENTS;
    if (!events.includes(event)) return null;
    return { url: own.url, secret: own.secret ?? null, headers: own.headers, source: "job" };
  }
  const w = settings.webhook;
  if (!w.url || !w.events.includes(event)) return null;
  return { url: w.url, secret: w.secret, headers: w.headers, source: "settings" };
}

/** Email per event, honoring the existing `notifyEvents` toggles. */
export function emailWantsEvent(info: JobNotifyEventInfo, events: NotifyEventSettings): boolean {
  switch (info.event) {
    case "approved":
    case "changes_remaining":
    case "budget_exceeded":
      return true;
    case "failed":
      return events.onFailed;
    case "stuck":
      return info.watchdog ? events.onWatchdogExhausted : events.onStuck;
    case "interrupted":
      return events.onInterrupted;
    case "stopped":
      return events.onStopped;
  }
}

function newDelivery(
  channel: NotifyChannel,
  nowMs: number,
  windowMs: number,
  target?: OutboxDelivery["target"],
): OutboxDelivery {
  return {
    channel,
    status: "pending",
    attempts: 0,
    createdAt: iso(nowMs),
    nextAttemptAt: iso(nowMs),
    giveUpAt: iso(nowMs + windowMs),
    lastAttemptAt: null,
    lastStatusCode: null,
    lastError: null,
    deliveredAt: null,
    failedAt: null,
    ...(target ? { target } : {}),
  };
}

// ── enqueue ─────────────────────────────────────────────────────────────────

export type EnqueueResult = { created: boolean; record: OutboxRecord | null };

/**
 * Record the job's current transition in the outbox (idempotent). Returns created=false when the
 * stage is not a notify event or the transition is already recorded.
 */
export async function enqueueJobTransition(
  config: RunnerConfig,
  job: JobRecord,
  opts: NotifyTiming & { settings?: RunnerSettings } = {},
): Promise<EnqueueResult> {
  const info = notifyEventForJob(job);
  if (!info) return { created: false, record: null };
  const dataDir = config.dataDir;
  const seq = job.stageSeq ?? 0;
  const file = recordFile(dataDir, job.id, info.event, seq);
  const nowMs = (opts.now ?? Date.now)();
  const windowMs = opts.retryWindowMs ?? DEFAULT_RETRY_WINDOW_MS;
  await mkdir(outboxDir(dataDir), { recursive: true });
  return withOutboxLock(dataDir, async () => {
    const existing = await readRecord(file);
    if (existing) return { created: false, record: existing };
    const settings = opts.settings ?? (await loadSettings(dataDir));
    const payload = buildJobNotifyPayload(config, job, info, { settings });
    const deliveries: OutboxDelivery[] = [];
    if (!job.dryRun) {
      const target = resolveWebhookTarget(job, settings, info.event);
      if (target) deliveries.push(newDelivery("webhook", nowMs, windowMs, target));
      if (
        resolveNotifyRecipient(config, settings.notify) &&
        emailWantsEvent(info, settings.notifyEvents)
      ) {
        deliveries.push(newDelivery("email", nowMs, windowMs));
      }
    }
    const record: OutboxRecord = {
      version: 1,
      idempotencyKey: payload.idempotencyKey,
      jobId: job.id,
      event: info.event,
      stageSeq: seq,
      createdAt: iso(nowMs),
      payload,
      deliveries,
      ...(deliveries.length
        ? {}
        : { skipped: job.dryRun ? "dry run" : "no webhook or email configured for this event" }),
      lease: null,
      ...(payload.checkpoint || payload.budget
        ? { checkpoint: { reminders: 0, lastReminderAt: null, autoContinue: null } }
        : {}),
    };
    await writeJsonFile(file, record);
    if (deliveries.length) {
      const channels = deliveries
        .map((d) => (d.target ? `webhook ${displayNotifyUrl(d.target.url)}` : d.channel))
        .join(", ");
      await jobLog(dataDir, job.id, `[notify] queued ${record.idempotencyKey} → ${channels}`);
    }
    return { created: true, record };
  });
}

/**
 * Back-fill transitions nobody recorded: jobs that changed stage while no runner was up, or
 * whose worker died before it could enqueue. Only transitions stamped by `saveJob`
 * (`stageChangedAt`) inside the lookback window count, so pre-upgrade history never fires.
 */
export async function reconcileJobTransitions(
  config: RunnerConfig,
  jobs: JobRecord[],
  opts: NotifyTiming = {},
): Promise<OutboxRecord[]> {
  const nowMs = (opts.now ?? Date.now)();
  const created: OutboxRecord[] = [];
  let settings: RunnerSettings | undefined;
  for (const job of jobs) {
    if (job.archivedAt || !job.stageChangedAt) continue;
    const changed = Date.parse(job.stageChangedAt);
    if (!Number.isFinite(changed) || nowMs - changed > RECONCILE_LOOKBACK_MS) continue;
    const info = notifyEventForJob(job);
    if (!info) continue;
    try {
      settings = settings ?? (await loadSettings(config.dataDir));
      const res = await enqueueJobTransition(config, job, { ...opts, settings });
      if (res.created && res.record) created.push(res.record);
    } catch (err) {
      console.warn(`[notify] reconcile ${job.id}: ${err instanceof Error ? err.message : err}`);
    }
  }
  return created;
}

// ── delivery ────────────────────────────────────────────────────────────────

function isDue(d: OutboxDelivery, nowMs: number): boolean {
  return d.status === "pending" && Date.parse(d.nextAttemptAt ?? "") <= nowMs;
}

export type DeliverOptions = NotifyTiming & {
  fetchImpl?: FetchFn;
  /** Only this job's records (job worker flush). */
  jobId?: string;
  /** Only this record. */
  idempotencyKey?: string;
};

export type DeliverSummary = { attempted: number; delivered: number; failed: number };

/** Send every due delivery once. Never throws for delivery errors. */
export async function deliverDueNotifications(
  config: RunnerConfig,
  opts: DeliverOptions = {},
): Promise<DeliverSummary> {
  const summary: DeliverSummary = { attempted: 0, delivered: 0, failed: 0 };
  const now = opts.now ?? Date.now;
  for (const file of await listRecordFiles(config.dataDir)) {
    const base = path.basename(file);
    if (opts.jobId && !base.startsWith(`${opts.jobId}--`)) continue;
    const peek = await readRecord(file);
    if (!peek || !peek.deliveries.some((d) => isDue(d, now()))) continue;
    if (opts.idempotencyKey && peek.idempotencyKey !== opts.idempotencyKey) continue;
    const claimed = await claim(config.dataDir, file, now(), opts.leaseMs ?? DEFAULT_LEASE_MS);
    if (!claimed) continue;
    try {
      await deliverRecord(config, claimed, opts, summary);
    } finally {
      claimed.lease = null;
      await withOutboxLock(config.dataDir, () => writeJsonFile(file, claimed)).catch((err) =>
        console.warn(
          `[notify] could not save ${base}: ${err instanceof Error ? err.message : err}`,
        ),
      );
    }
  }
  return summary;
}

async function claim(
  dataDir: string,
  file: string,
  nowMs: number,
  leaseMs: number,
): Promise<OutboxRecord | null> {
  return withOutboxLock(dataDir, async () => {
    const rec = await readRecord(file);
    if (!rec || !rec.deliveries.some((d) => isDue(d, nowMs))) return null;
    if (rec.lease && Date.parse(rec.lease.until) > nowMs) return null;
    rec.lease = { owner: leaseOwner(), until: iso(nowMs + leaseMs) };
    await writeJsonFile(file, rec);
    return rec;
  });
}

async function deliverRecord(
  config: RunnerConfig,
  rec: OutboxRecord,
  opts: DeliverOptions,
  summary: DeliverSummary,
): Promise<void> {
  const now = opts.now ?? Date.now;
  // Index loop on purpose: a failing webhook appends an email_fallback that goes out this pass.
  for (let i = 0; i < rec.deliveries.length; i += 1) {
    const d = rec.deliveries[i];
    if (!isDue(d, now())) continue;
    summary.attempted += 1;
    d.attempts += 1;
    d.lastAttemptAt = iso(now());
    const result = await attemptDelivery(config, rec, d, opts);
    if (result.ok) {
      d.status = "delivered";
      d.deliveredAt = iso(now());
      d.nextAttemptAt = null;
      d.lastStatusCode = result.status;
      d.lastError = null;
      summary.delivered += 1;
      await jobLog(
        config.dataDir,
        rec.jobId,
        `[notify] ${d.channel} delivered ${rec.idempotencyKey} (attempt ${d.attempts})`,
      );
      continue;
    }
    d.lastStatusCode = result.status;
    d.lastError = result.error;
    const delay = nextRetryDelayMs(
      d.attempts,
      result.retryAfterMs,
      opts.random,
      opts.backoff ?? DEFAULT_BACKOFF,
    );
    const next = now() + delay;
    if (result.retryable && next <= Date.parse(d.giveUpAt)) {
      d.nextAttemptAt = iso(next);
      await jobLog(
        config.dataDir,
        rec.jobId,
        `[notify] ${d.channel} attempt ${d.attempts} for ${rec.idempotencyKey} failed (${result.error}); retry at ${d.nextAttemptAt}`,
      );
      continue;
    }
    d.status = "failed";
    d.failedAt = iso(now());
    d.nextAttemptAt = null;
    summary.failed += 1;
    const why = result.retryable ? "retry window exhausted" : "not retryable";
    const line = `[notify] ${d.channel} FAILED for ${rec.idempotencyKey} after ${d.attempts} attempt(s) (${why}): ${result.error}`;
    console.warn(line);
    await jobLog(config.dataDir, rec.jobId, line);
    if (d.channel === "webhook") await addEmailFallback(config, rec, now(), opts);
  }
}

async function addEmailFallback(
  config: RunnerConfig,
  rec: OutboxRecord,
  nowMs: number,
  opts: DeliverOptions,
): Promise<void> {
  if (rec.deliveries.some((d) => d.channel === "email_fallback")) return;
  const settings = await loadSettings(config.dataDir).catch(() => null);
  if (!settings || !resolveNotifyRecipient(config, settings.notify)) {
    await jobLog(
      config.dataDir,
      rec.jobId,
      `[notify] no email fallback for ${rec.idempotencyKey}: email notify is not configured`,
    );
    return;
  }
  rec.deliveries.push(
    newDelivery("email_fallback", nowMs, opts.retryWindowMs ?? DEFAULT_RETRY_WINDOW_MS),
  );
}

async function attemptDelivery(
  config: RunnerConfig,
  rec: OutboxRecord,
  d: OutboxDelivery,
  opts: DeliverOptions,
): Promise<AttemptResult> {
  if (d.channel === "webhook") {
    if (!d.target?.url) {
      return { ok: false, retryable: false, status: null, error: "no target", retryAfterMs: null };
    }
    return postWebhook(d.target, rec.payload, {
      attempt: d.attempts,
      idempotencyKey: rec.idempotencyKey,
      event: rec.event,
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS,
      nowMs: (opts.now ?? Date.now)(),
    });
  }
  return sendEmailDelivery(config, rec, d, opts);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function formatNotifyEmail(
  rec: OutboxRecord,
  channel: NotifyChannel,
): { subject: string; html: string } {
  const p = rec.payload;
  const webhook = rec.deliveries.find((d) => d.channel === "webhook");
  const headline =
    channel === "email_fallback"
      ? `Webhook delivery FAILED — ${EVENT_HEADLINE[p.event]}: ${p.branch}`
      : `${EVENT_HEADLINE[p.event]}: ${p.branch}`;
  const rows: [string, string][] = [
    ["Repo", p.repo],
    ["Branch", p.branch],
    ["Stage", p.stage],
    ["Rounds", `${p.rounds.used}/${p.rounds.max}`],
    ["Reason", p.reason],
  ];
  if (channel === "email_fallback" && webhook) {
    rows.push(["Webhook", webhook.target ? displayNotifyUrl(webhook.target.url) : "(unknown)"]);
    rows.push(["Attempts", String(webhook.attempts)]);
    rows.push(["Last error", webhook.lastError ?? "(none)"]);
  }
  const link = (href: string) => `<a href="${escapeHtml(href)}">${escapeHtml(href)}</a>`;
  const html = [
    `<h2>${escapeHtml(headline)}</h2>`,
    `<p>Job ${escapeHtml(p.jobId)} · ${escapeHtml(p.title)}</p>`,
    `<table>${rows.map(([k, v]) => `<tr><th align="left">${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join("")}</table>`,
    p.prUrl ? `<p>PR: ${link(p.prUrl)}</p>` : "<p>(no PR link)</p>",
    `<p>Dashboard: ${link(p.dashboardUrl)}</p>`,
    `<p style="color:#888">Event ${escapeHtml(rec.idempotencyKey)}</p>`,
  ].join("");
  return { subject: headline, html };
}

async function sendEmailDelivery(
  config: RunnerConfig,
  rec: OutboxRecord,
  d: OutboxDelivery,
  opts: DeliverOptions,
): Promise<AttemptResult> {
  const settings = await loadSettings(config.dataDir);
  const to = resolveNotifyRecipient(config, settings.notify);
  if (!to || !config.resendApiKey) {
    return {
      ok: false,
      retryable: false,
      status: null,
      error: "email notify is not configured (enable it and set Resend + recipient)",
      retryAfterMs: null,
    };
  }
  const { subject, html } = formatNotifyEmail(rec, d.channel);
  try {
    const res = await sendResendEmail(
      config.resendApiKey,
      { to, subject, html, idempotencyKey: `${rec.idempotencyKey}:${d.channel}` },
      opts.fetchImpl,
    );
    if (res.ok) return { ok: true, status: 200 };
    const status = res.status ?? null;
    return {
      ok: false,
      retryable: status == null || status === 408 || status === 429 || status >= 500,
      status,
      error: redactSecrets(`Resend ${status ?? ""}: ${res.error}`).slice(0, 300),
      retryAfterMs: null,
    };
  } catch (err) {
    return {
      ok: false,
      retryable: true,
      status: null,
      error: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300),
      retryAfterMs: null,
    };
  }
}

// ── read side ───────────────────────────────────────────────────────────────

export async function listOutboxRecords(dataDir: string): Promise<OutboxRecord[]> {
  const out: OutboxRecord[] = [];
  for (const file of await listRecordFiles(dataDir)) {
    const rec = await readRecord(file);
    if (rec) out.push(rec);
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function toNotificationViews(rec: OutboxRecord): JobNotificationView[] {
  return rec.deliveries.map((d) => ({
    idempotencyKey: rec.idempotencyKey,
    event: rec.event,
    stageSeq: rec.stageSeq,
    createdAt: rec.createdAt,
    channel: d.channel,
    status: d.status,
    attempts: d.attempts,
    nextAttemptAt: d.nextAttemptAt,
    lastError: d.lastError,
    lastStatusCode: d.lastStatusCode,
    deliveredAt: d.deliveredAt,
    failedAt: d.failedAt,
    target: d.target ? displayNotifyUrl(d.target.url) : null,
  }));
}

/** jobId → delivery views, oldest first. */
export async function notificationsByJob(
  dataDir: string,
): Promise<Map<string, JobNotificationView[]>> {
  const map = new Map<string, JobNotificationView[]>();
  for (const rec of await listOutboxRecords(dataDir)) {
    const views = toNotificationViews(rec);
    if (!views.length) continue;
    map.set(rec.jobId, [...(map.get(rec.jobId) ?? []), ...views]);
  }
  return map;
}

/** Drop settled records past retention. Pending ones are never pruned. */
export async function pruneOutbox(dataDir: string, nowMs = Date.now()): Promise<number> {
  let removed = 0;
  for (const file of await listRecordFiles(dataDir)) {
    const rec = await readRecord(file);
    if (!rec) continue;
    if (rec.deliveries.some((d) => d.status === "pending")) continue;
    if (nowMs - Date.parse(rec.createdAt) < OUTBOX_RETENTION_MS) continue;
    await withOutboxLock(dataDir, () => unlink(file)).catch(() => undefined);
    removed += 1;
  }
  return removed;
}

// ── test send ───────────────────────────────────────────────────────────────

export type TestNotifyResult = {
  ok: boolean;
  target: string;
  status: number | null;
  error: string | null;
  signed: boolean;
};

/** One immediate POST of a sample `changes_remaining` payload (test: true). Not queued. */
export async function sendTestNotification(
  config: RunnerConfig,
  target: NotifyTarget,
  opts: { fetchImpl?: FetchFn; timeoutMs?: number } = {},
): Promise<TestNotifyResult> {
  const nowIso = new Date().toISOString();
  const jobId = `test-${randomUUID().slice(0, 8)}`;
  const sample = {
    id: jobId,
    title: "Test notification",
    repoSlug: "example/repo",
    input: { branch: "prgenie/test-notify" },
    prUrl: null,
    prNumber: null,
    stage: "changes_remaining",
    stageSeq: 0,
    stageChangedAt: nowIso,
    updatedAt: nowIso,
    lastVerdict: "CHANGES",
    reviewRound: 3,
    maxRounds: 3,
    error: null,
  } as unknown as JobRecord;
  const info = notifyEventForJob(sample)!;
  const payload = buildJobNotifyPayload(config, sample, info, { test: true, nowIso });
  const res = await postWebhook(target, payload, {
    attempt: 1,
    idempotencyKey: payload.idempotencyKey,
    event: payload.event,
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs,
  });
  return {
    ok: res.ok,
    target: displayNotifyUrl(target.url),
    status: res.status,
    error: res.ok ? null : res.error,
    signed: Boolean(target.secret),
  };
}

// ── checkpoint reminders / auto-continue ────────────────────────────────────

export type CheckpointTickDeps = NotifyTiming & {
  /** Engine continue (one call resumes fix→review). */
  continueJob?: (id: string, extraRounds: number, prompt: string) => Promise<unknown>;
};

export type CheckpointTickResult = { reminders: string[]; autoContinued: string[] };

/**
 * For each job waiting at a round-cap checkpoint: auto-continue it (policy `auto`, no loop
 * flagged, under the ceiling, timeout passed) or send a reminder so a waiting checkpoint is never
 * silent. Claims happen under the outbox lock, so concurrent runners act once.
 */
export async function runCheckpointTick(
  config: RunnerConfig,
  jobs: JobRecord[],
  deps: CheckpointTickDeps = {},
): Promise<CheckpointTickResult> {
  const result: CheckpointTickResult = { reminders: [], autoContinued: [] };
  const now = deps.now ?? Date.now;
  let settings: RunnerSettings | undefined;
  for (const job of jobs) {
    const isBudget = job.stage === "budget_exceeded";
    if ((job.stage !== "changes_remaining" && !isBudget) || job.archivedAt || job.dryRun) continue;
    const event: JobNotifyEvent = isBudget ? "budget_exceeded" : "changes_remaining";
    const seq = job.stageSeq ?? 0;
    const file = recordFile(config.dataDir, job.id, event, seq);
    try {
      settings = settings ?? (await loadSettings(config.dataDir));
      const policy = resolveCheckpointPolicy(settings.checkpointPolicy, job.input.checkpointPolicy);
      const changedMs = Date.parse(job.stageChangedAt ?? job.updatedAt);
      const roundInfo = buildCheckpointInfo(job, policy, changedMs);
      // A budget pause never auto-continues (#280): spending more needs a raised budget.
      const info = isBudget
        ? {
            ...roundInfo,
            autoContinueAt: null,
            suggestedExtraRounds: null,
            waitReason: "Token budget reached: continue_job with a higher tokenBudget to resume",
          }
        : roundInfo;
      const claimed = await withOutboxLock(config.dataDir, async () => {
        const rec = await readRecord(file);
        if (!rec) return null;
        const state: CheckpointState = rec.checkpoint ?? {
          reminders: 0,
          lastReminderAt: null,
          autoContinue: null,
        };
        const action = decideCheckpointAction(info, state, changedMs, now());
        if (action.kind === "none") return null;
        if (action.kind === "auto_continue" && !deps.continueJob) return null;
        if (action.kind === "auto_continue") {
          state.autoContinue = {
            status: "started",
            at: iso(now()),
            extraRounds: action.extraRounds,
          };
        } else {
          state.reminders = action.reminder;
          state.lastReminderAt = iso(now());
        }
        rec.checkpoint = state;
        await writeJsonFile(file, rec);
        return { rec, action };
      });
      if (!claimed) continue;
      const { rec, action } = claimed;
      if (action.kind === "remind") {
        await enqueueReminder(config, job, rec, info, action.reminder, deps);
        result.reminders.push(`${rec.idempotencyKey}:reminder-${action.reminder}`);
        continue;
      }
      if (action.kind !== "auto_continue") continue;
      const prompt =
        `Auto-continue at the round-cap checkpoint (policy auto, +${action.extraRounds} round(s), ` +
        `ceiling ${info.ceiling}). Address the latest review findings.`;
      let status: "done" | "failed" = "done";
      let error: string | undefined;
      try {
        await deps.continueJob!(job.id, action.extraRounds, prompt);
        result.autoContinued.push(job.id);
        await jobLog(
          config.dataDir,
          job.id,
          `[notify] checkpoint auto-continue +${action.extraRounds} round(s) (${rec.idempotencyKey})`,
        );
      } catch (err) {
        status = "failed";
        error = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
        await jobLog(config.dataDir, job.id, `[notify] checkpoint auto-continue failed: ${error}`);
      }
      await withOutboxLock(config.dataDir, async () => {
        const fresh = (await readRecord(file)) ?? rec;
        const st = fresh.checkpoint ?? rec.checkpoint!;
        st.autoContinue = { ...st.autoContinue!, status, ...(error ? { error } : {}) };
        // A failed auto-continue falls back to waiting: restart the reminder clock now.
        if (status === "failed") st.lastReminderAt = iso(now() - info.reminderIntervalMs);
        fresh.checkpoint = st;
        await writeJsonFile(file, fresh);
      });
    } catch (err) {
      console.warn(`[notify] checkpoint ${job.id}: ${err instanceof Error ? err.message : err}`);
    }
  }
  return result;
}

async function enqueueReminder(
  config: RunnerConfig,
  job: JobRecord,
  rec: OutboxRecord,
  info: ReturnType<typeof buildCheckpointInfo>,
  n: number,
  opts: NotifyTiming,
): Promise<void> {
  const nowMs = (opts.now ?? Date.now)();
  const windowMs = opts.retryWindowMs ?? DEFAULT_RETRY_WINDOW_MS;
  const event = rec.event;
  const file = recordFile(config.dataDir, job.id, event, rec.stageSeq, `-r${n}`);
  const key = `${rec.idempotencyKey}:reminder-${n}`;
  const minutes = Math.round((nowMs - Date.parse(rec.payload.occurredAt)) / 60_000);
  const isBudget = event === "budget_exceeded";
  const payload: JobNotifyPayload = {
    ...rec.payload,
    idempotencyKey: key,
    reminder: n,
    ...(isBudget ? { budget: buildBudgetInfo(job) } : { checkpoint: info }),
    text: `Reminder ${n}/${info.maxReminders}: ${rec.payload.branch} has waited ${minutes} min at the ${isBudget ? "token budget" : "round-cap"} checkpoint. ${rec.payload.text}`,
  };
  const deliveries = rec.deliveries
    .filter((d) => d.channel === "webhook" || d.channel === "email")
    .map((d) => newDelivery(d.channel, nowMs, windowMs, d.target));
  await withOutboxLock(config.dataDir, async () => {
    if (await readRecord(file)) return;
    const reminder: OutboxRecord = {
      version: 1,
      idempotencyKey: key,
      jobId: job.id,
      event,
      stageSeq: rec.stageSeq,
      createdAt: iso(nowMs),
      payload,
      deliveries,
      ...(deliveries.length ? {} : { skipped: "no webhook or email configured for this event" }),
      lease: null,
      reminderOf: rec.idempotencyKey,
    };
    await writeJsonFile(file, reminder);
  });
  await jobLog(config.dataDir, job.id, `[notify] checkpoint reminder ${n} queued (${key})`);
}
