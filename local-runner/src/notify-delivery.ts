import { createHmac } from "node:crypto";
import { redactSecrets } from "./http-request.js";
import type { FetchFn } from "./resend.js";
import { runnerCliVersion } from "./version.js";
import type { JobNotifyEvent } from "./types.js";
import type { CheckpointInfo } from "./job-checkpoint.js";
import type { BudgetInfo, NotifyTokens } from "./token-budget.js";
import type { NotifyLocalReview } from "./local-review.js";

/** Webhook body (#277). Stable across retries; only headers change per attempt. */
export type JobNotifyPayload = {
  /** Payload schema version. */
  version: 1;
  /** `true` only for Setup / `test_notify` sends. */
  test: boolean;
  event: JobNotifyEvent;
  /** `jobId:event:stageSeq`; identical on every retry of the same transition. */
  idempotencyKey: string;
  jobId: string;
  title: string;
  /** `owner/repo` when known, else the runner's repo slug. */
  repo: string;
  branch: string;
  prUrl: string | null;
  prNumber: number | null;
  /** Raw job stage (an `interrupted` job killed by the watchdog reports event `stuck`). */
  stage: string;
  stageSeq: number;
  verdict: "APPROVE" | "CHANGES" | null;
  rounds: { used: number; max: number };
  /** Short, token-redacted reason. */
  reason: string;
  /** True for every event except `approved`: someone should look. */
  attention: boolean;
  /** True when a watchdog (stage or worker) ended the run. */
  watchdog: boolean;
  dashboardUrl: string;
  /** When the transition was persisted (ISO 8601). */
  occurredAt: string;
  /** One-line human summary (handy for chat/LLM receivers). */
  text: string;
  runner: { name: "prgenie-local-runner"; version: string };
  /**
   * Round-cap checkpoint details (`changes_remaining` only): per-round findings and files, loop
   * assessment, and the ready-to-use continue_job call.
   */
  checkpoint?: CheckpointInfo;
  /**
   * Budget checkpoint details (`budget_exceeded` only, #280): budget, usage by stage and round,
   * a suggested raised budget and the ready-to-use continue_job call.
   */
  budget?: BudgetInfo;
  /** Token usage so far (#280): totals, budget, by stage and per review round. */
  tokens?: NotifyTokens;
  /**
   * Local review mode: the latest round's verdict and feedback (tail, capped), since it is not on
   * the PR. `postedToPr` flags a reviewer that wrote to GitHub anyway.
   */
  localReview?: NotifyLocalReview;
  /** Reminder number (1, 2, …) when this re-notifies a checkpoint nobody continued. */
  reminder?: number;
};

export type NotifyTarget = {
  url: string;
  secret?: string | null;
  headers?: Record<string, string>;
};

export type AttemptResult =
  | { ok: true; status: number }
  | {
      ok: false;
      /** Worth retrying: network error, timeout, 408, 429 or 5xx. */
      retryable: boolean;
      status: number | null;
      error: string;
      /** Parsed `Retry-After`, when the receiver sent one. */
      retryAfterMs: number | null;
    };

export const SIGNATURE_HEADER = "X-PRGenie-Signature";
export const TIMESTAMP_HEADER = "X-PRGenie-Timestamp";
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 10_000;

/**
 * `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Receivers recompute it over
 * the raw body and reject timestamps outside a few minutes to stop replays.
 */
export function signWebhookBody(secret: string, timestampSec: number, body: string): string {
  const mac = createHmac("sha256", secret).update(`${timestampSec}.${body}`).digest("hex");
  return `t=${timestampSec},v1=${mac}`;
}

/** Reference verifier (receivers can copy it; tests use it). */
export function verifyWebhookSignature(
  secret: string,
  header: string,
  body: string,
  nowSec = Math.floor(Date.now() / 1000),
  toleranceSec = 300,
): boolean {
  const parts = Object.fromEntries(
    header.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(nowSec - t) > toleranceSec || !parts.v1) return false;
  const expected = signWebhookBody(secret, t, body).split("v1=")[1];
  if (expected.length !== parts.v1.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1)
    diff |= expected.charCodeAt(i) ^ parts.v1.charCodeAt(i);
  return diff === 0;
}

/** Seconds or HTTP-date; null when absent or unparseable. */
export function parseRetryAfter(value: string | null, nowMs = Date.now()): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return null;
  return Math.max(0, t - nowMs);
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export type BackoffPolicy = {
  baseMs: number;
  maxMs: number;
  /** Longest a Retry-After can push the next attempt out. */
  maxRetryAfterMs: number;
};

export const DEFAULT_BACKOFF: BackoffPolicy = {
  baseMs: 5_000,
  maxMs: 60 * 60_000,
  maxRetryAfterMs: 6 * 60 * 60_000,
};

/**
 * Exponential backoff with jitter: attempt n (1-based, the one that just failed) waits
 * base*2^(n-1) capped at max, scaled into [50%, 100%] by `random`. A larger Retry-After wins.
 */
export function nextRetryDelayMs(
  attempts: number,
  retryAfterMs: number | null,
  random: () => number = Math.random,
  policy: BackoffPolicy = DEFAULT_BACKOFF,
): number {
  const exp = Math.min(policy.maxMs, policy.baseMs * 2 ** Math.max(0, Math.min(attempts - 1, 30)));
  const jittered = Math.round(exp * (0.5 + 0.5 * Math.min(1, Math.max(0, random()))));
  if (retryAfterMs != null) {
    return Math.max(jittered, Math.min(retryAfterMs, policy.maxRetryAfterMs));
  }
  return jittered;
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    const causeMsg = cause instanceof Error ? `: ${cause.message}` : "";
    return `${err.name === "TimeoutError" || err.name === "AbortError" ? "timeout" : err.message}${causeMsg}`;
  }
  return String(err);
}

/** One POST; never throws. */
export async function postWebhook(
  target: NotifyTarget,
  payload: unknown,
  opts: {
    attempt: number;
    idempotencyKey: string;
    event: string;
    fetchImpl?: FetchFn;
    timeoutMs?: number;
    nowMs?: number;
  },
): Promise<AttemptResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const body = JSON.stringify(payload);
  const ts = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const headers: Record<string, string> = {
    ...(target.headers ?? {}),
    "Content-Type": "application/json",
    "User-Agent": `prgenie-local-runner/${runnerCliVersion()}`,
    "Idempotency-Key": opts.idempotencyKey,
    "X-PRGenie-Event": opts.event,
    "X-PRGenie-Delivery": opts.idempotencyKey,
    "X-PRGenie-Attempt": String(opts.attempt),
    [TIMESTAMP_HEADER]: String(ts),
  };
  if (target.secret) headers[SIGNATURE_HEADER] = signWebhookBody(target.secret, ts, body);
  // A referenced timer (not AbortSignal.timeout, whose timer is unref'd) so the attempt always
  // settles: a stalled request with no live socket cannot let the process exit mid-attempt.
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Webhook timeout after ${timeoutMs}ms`, "TimeoutError"));
  }, timeoutMs);
  try {
    const res = await fetchImpl(target.url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: controller.signal,
    });
    // Drain so the socket is released; the body is not trusted or stored beyond a short excerpt.
    const text = await res.text().catch(() => "");
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    const excerpt = redactSecrets(text.replace(/\s+/g, " ").trim()).slice(0, 200);
    return {
      ok: false,
      retryable: isRetryableStatus(res.status),
      status: res.status,
      error: `HTTP ${res.status}${excerpt ? `: ${excerpt}` : ""}`,
      retryAfterMs: parseRetryAfter(res.headers.get("retry-after"), opts.nowMs),
    };
  } catch (err) {
    return {
      ok: false,
      retryable: true,
      status: null,
      error: redactSecrets(errorText(err)).slice(0, 300),
      retryAfterMs: null,
    };
  } finally {
    clearTimeout(timer);
  }
}
