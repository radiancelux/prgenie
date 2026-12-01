import { MAX_ROUNDS_MAX } from "./runner-policy.js";
import type { CheckpointMode, CheckpointPolicy, JobNotifyConfig, JobNotifyEvent } from "./types.js";
import { ValidationError } from "./validation-error.js";

/** Every job notify event (#277), in the order docs and the Setup page list them. */
export const JOB_NOTIFY_EVENTS: readonly JobNotifyEvent[] = [
  "changes_remaining",
  "budget_exceeded",
  "failed",
  "stuck",
  "interrupted",
  "stopped",
  "approved",
];

/** Runner-wide default webhook (#277); a job's own `notify` wins. */
export type WebhookSettings = {
  url: string | null;
  secret: string | null;
  headers: Record<string, string>;
  events: JobNotifyEvent[];
  /**
   * Event list schema (#280). Lists saved before `budget_exceeded` existed (no schema) get it
   * added when they include `changes_remaining`, so budget pauses reach the same receiver.
   */
  eventsSchema?: number;
};

/** Current {@link WebhookSettings.eventsSchema}. */
export const WEBHOOK_EVENTS_SCHEMA = 2;

export type WebhookSettingsPublic = {
  url: string | null;
  events: JobNotifyEvent[];
  hasSecret: boolean;
  /** Header names only; values are never returned. */
  headerNames: string[];
};

export const DEFAULT_WEBHOOK_SETTINGS: WebhookSettings = {
  url: null,
  secret: null,
  headers: {},
  events: [...JOB_NOTIFY_EVENTS],
  eventsSchema: WEBHOOK_EVENTS_SCHEMA,
};

export const NOTIFY_URL_MAX = 2048;
export const NOTIFY_SECRET_MIN = 16;
export const NOTIFY_SECRET_MAX = 512;
export const NOTIFY_HEADERS_MAX = 10;
const HEADER_VALUE_MAX = 2048;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
/** Headers the runner owns; a target cannot override them. */
const RESERVED_HEADERS = new Set([
  "content-type",
  "content-length",
  "host",
  "user-agent",
  "idempotency-key",
  "connection",
  "transfer-encoding",
]);
/** Shown instead of a stored secret or header value. */
export const MASKED_VALUE = "••••••••";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isJobNotifyEvent(v: unknown): v is JobNotifyEvent {
  return typeof v === "string" && (JOB_NOTIFY_EVENTS as readonly string[]).includes(v);
}

/** http(s) URL check; returns the trimmed URL. */
export function validateNotifyUrl(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ValidationError(`${label} must be an http(s) URL`);
  }
  const url = raw.trim();
  if (url.length > NOTIFY_URL_MAX) {
    throw new ValidationError(`${label} must be at most ${NOTIFY_URL_MAX} characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError(`${label} must be an http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError(`${label} must be an http(s) URL`);
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError(`${label} must not embed credentials; use secret or headers`);
  }
  return url;
}

export function validateNotifySecret(raw: unknown, label: string): string {
  if (typeof raw !== "string") throw new ValidationError(`${label} must be a string`);
  const secret = raw.trim();
  if (secret.length < NOTIFY_SECRET_MIN || secret.length > NOTIFY_SECRET_MAX) {
    throw new ValidationError(
      `${label} must be ${NOTIFY_SECRET_MIN}-${NOTIFY_SECRET_MAX} characters`,
    );
  }
  return secret;
}

export function validateNotifyEvents(raw: unknown, label: string): JobNotifyEvent[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ValidationError(
      `${label} must be a non-empty array of: ${JOB_NOTIFY_EVENTS.join(", ")}`,
    );
  }
  const out: JobNotifyEvent[] = [];
  for (const v of raw) {
    if (!isJobNotifyEvent(v)) {
      throw new ValidationError(`${label} entries must be one of: ${JOB_NOTIFY_EVENTS.join(", ")}`);
    }
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

export function validateNotifyHeaders(raw: unknown, label: string): Record<string, string> {
  if (!isPlainObject(raw)) throw new ValidationError(`${label} must be an object`);
  const entries = Object.entries(raw);
  if (entries.length > NOTIFY_HEADERS_MAX) {
    throw new ValidationError(`${label} allows at most ${NOTIFY_HEADERS_MAX} entries`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const name = k.trim();
    const lower = name.toLowerCase();
    if (!HEADER_NAME_RE.test(name)) {
      throw new ValidationError(`${label} has an invalid header name: ${JSON.stringify(k)}`);
    }
    if (RESERVED_HEADERS.has(lower) || lower.startsWith("x-prgenie-")) {
      throw new ValidationError(`${label} cannot set reserved header ${name}`);
    }
    if (typeof v !== "string" || !v.trim() || v.length > HEADER_VALUE_MAX || /[\r\n]/.test(v)) {
      throw new ValidationError(`${label}["${name}"] must be a single-line non-empty string`);
    }
    out[name] = v.trim();
  }
  return out;
}

/**
 * start_job / POST /api/jobs `notify` (#277). Accepts a URL string, `false`, or
 * `{ url, secret?, headers?, events? }`. `callbackUrl` is an alias for a bare URL.
 */
export function validateJobNotify(
  raw: unknown,
  callbackUrl?: unknown,
): JobNotifyConfig | false | undefined {
  if (raw === undefined || raw === null) {
    if (callbackUrl === undefined || callbackUrl === null) return undefined;
    return { url: validateNotifyUrl(callbackUrl, "callbackUrl") };
  }
  if (callbackUrl !== undefined && callbackUrl !== null) {
    throw new ValidationError("pass either notify or callbackUrl, not both");
  }
  if (raw === false) return false;
  if (typeof raw === "string") return { url: validateNotifyUrl(raw, "notify") };
  if (!isPlainObject(raw)) {
    throw new ValidationError("notify must be an object, a URL string, or false");
  }
  for (const key of Object.keys(raw)) {
    if (!["url", "secret", "headers", "events"].includes(key)) {
      throw new ValidationError(`notify.${key} is not supported (url, secret, headers, events)`);
    }
  }
  const out: JobNotifyConfig = { url: validateNotifyUrl(raw.url, "notify.url") };
  if (raw.secret !== undefined && raw.secret !== null) {
    out.secret = validateNotifySecret(raw.secret, "notify.secret");
  }
  if (raw.headers !== undefined && raw.headers !== null) {
    const headers = validateNotifyHeaders(raw.headers, "notify.headers");
    if (Object.keys(headers).length) out.headers = headers;
  }
  if (raw.events !== undefined && raw.events !== null) {
    out.events = validateNotifyEvents(raw.events, "notify.events");
  }
  return out;
}

export type WebhookSettingsPatch = {
  url?: string | null;
  /** null clears; undefined keeps. */
  secret?: string | null;
  /** Replaces the map; null clears. */
  headers?: Record<string, string> | null;
  events?: JobNotifyEvent[];
};

function isMaskedPlaceholder(v: unknown): boolean {
  return typeof v === "string" && /^•+$/.test(v.trim());
}

/** PATCH /api/settings `webhook` (#277). A masked placeholder keeps the stored secret. */
export function validateWebhookPatch(raw: unknown): WebhookSettingsPatch {
  if (!isPlainObject(raw)) throw new ValidationError("webhook must be an object");
  for (const key of Object.keys(raw)) {
    if (!["url", "secret", "headers", "events"].includes(key)) {
      throw new ValidationError(`webhook.${key} is not supported (url, secret, headers, events)`);
    }
  }
  const out: WebhookSettingsPatch = {};
  if (raw.url !== undefined) {
    out.url = raw.url === null || raw.url === "" ? null : validateNotifyUrl(raw.url, "webhook.url");
  }
  if (raw.secret !== undefined && !isMaskedPlaceholder(raw.secret)) {
    out.secret =
      raw.secret === null || raw.secret === ""
        ? null
        : validateNotifySecret(raw.secret, "webhook.secret");
  }
  if (raw.headers !== undefined) {
    out.headers =
      raw.headers === null ? null : validateNotifyHeaders(raw.headers, "webhook.headers");
  }
  if (raw.events !== undefined) out.events = validateNotifyEvents(raw.events, "webhook.events");
  return out;
}

/** Lenient on-disk parse: a hand-edited bad value drops that field, not the whole block. */
export function parseWebhookSettings(raw: unknown): WebhookSettings {
  if (!isPlainObject(raw)) return { ...DEFAULT_WEBHOOK_SETTINGS, headers: {} };
  const pick = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  return {
    url: pick(() => (raw.url ? validateNotifyUrl(raw.url, "webhook.url") : null), null),
    secret: pick(
      () => (raw.secret ? validateNotifySecret(raw.secret, "webhook.secret") : null),
      null,
    ),
    headers: pick(() => (raw.headers ? validateNotifyHeaders(raw.headers, "h") : {}), {}),
    events: upgradeWebhookEvents(
      pick(
        () =>
          raw.events === undefined ? [...JOB_NOTIFY_EVENTS] : validateNotifyEvents(raw.events, "e"),
        [...JOB_NOTIFY_EVENTS],
      ),
      raw.eventsSchema,
    ),
    eventsSchema: WEBHOOK_EVENTS_SCHEMA,
  };
}

/** Pre-#280 lists that wanted round-cap checkpoints also get budget checkpoints. */
export function upgradeWebhookEvents(events: JobNotifyEvent[], schema: unknown): JobNotifyEvent[] {
  if (schema === WEBHOOK_EVENTS_SCHEMA) return events;
  if (events.includes("changes_remaining") && !events.includes("budget_exceeded")) {
    const i = events.indexOf("changes_remaining");
    return [...events.slice(0, i + 1), "budget_exceeded", ...events.slice(i + 1)];
  }
  return events;
}

export function mergeWebhookSettings(
  current: WebhookSettings,
  patch: WebhookSettingsPatch | undefined,
): WebhookSettings {
  if (!patch) return current;
  return {
    url: patch.url !== undefined ? patch.url : current.url,
    secret: patch.secret !== undefined ? patch.secret : current.secret,
    headers: patch.headers !== undefined ? { ...(patch.headers ?? {}) } : { ...current.headers },
    events: patch.events !== undefined ? [...patch.events] : [...current.events],
    eventsSchema: WEBHOOK_EVENTS_SCHEMA,
  };
}

export function toPublicWebhookSettings(w: WebhookSettings): WebhookSettingsPublic {
  return {
    url: w.url,
    events: [...w.events],
    hasSecret: Boolean(w.secret),
    headerNames: Object.keys(w.headers),
  };
}

/** Job `input.notify` for API output: secret and header values masked (#277). */
export function maskJobNotify(
  notify: JobNotifyConfig | false | undefined,
): JobNotifyConfig | false | undefined {
  if (!notify) return notify;
  const out: JobNotifyConfig = { url: notify.url };
  if (notify.secret) out.secret = MASKED_VALUE;
  if (notify.headers) {
    out.headers = Object.fromEntries(Object.keys(notify.headers).map((k) => [k, MASKED_VALUE]));
  }
  if (notify.events) out.events = [...notify.events];
  return out;
}

/** Origin + path only, for logs and API views (query strings often carry keys). */
export function displayNotifyUrl(url: string): string {
  try {
    const u = new URL(url);
    const pathPart = u.pathname.length > 48 ? `${u.pathname.slice(0, 48)}…` : u.pathname;
    return `${u.origin}${pathPart}${u.search ? "?…" : ""}`;
  } catch {
    return "(invalid url)";
  }
}

// ── checkpoint policy (#277) ────────────────────────────────────────────────

export const CHECKPOINT_MODES: readonly CheckpointMode[] = ["wait", "auto"];

export const CHECKPOINT_BOUNDS = {
  autoContinueAfterMs: { min: 60_000, max: 24 * 60 * 60_000 },
  autoExtraRounds: { min: 1, max: 5 },
  maxTotalRounds: { min: 1, max: MAX_ROUNDS_MAX },
  reminderIntervalMs: { min: 5 * 60_000, max: 24 * 60 * 60_000 },
  maxReminders: { min: 0, max: 10 },
} as const;

export const DEFAULT_CHECKPOINT_POLICY: CheckpointPolicy = {
  mode: "wait",
  autoContinueAfterMs: 30 * 60_000,
  autoExtraRounds: 2,
  maxTotalRounds: MAX_ROUNDS_MAX,
  reminderIntervalMs: 60 * 60_000,
  maxReminders: 2,
};

type CheckpointNumKey = Exclude<keyof CheckpointPolicy, "mode">;
const CHECKPOINT_NUM_KEYS = Object.keys(CHECKPOINT_BOUNDS) as CheckpointNumKey[];

/** Strict parse of a (partial) checkpoint policy; `"wait"` / `"auto"` shorthand sets only mode. */
export function validateCheckpointPolicy(
  raw: unknown,
  label = "checkpointPolicy",
): Partial<CheckpointPolicy> {
  if (raw === "wait" || raw === "auto") return { mode: raw };
  if (!isPlainObject(raw)) {
    throw new ValidationError(`${label} must be "wait", "auto", or an object`);
  }
  const out: Partial<CheckpointPolicy> = {};
  for (const key of Object.keys(raw)) {
    if (key !== "mode" && !(CHECKPOINT_NUM_KEYS as string[]).includes(key)) {
      throw new ValidationError(
        `${label}.${key} is not supported (mode, ${CHECKPOINT_NUM_KEYS.join(", ")})`,
      );
    }
  }
  if (raw.mode !== undefined) {
    if (!CHECKPOINT_MODES.includes(raw.mode as CheckpointMode)) {
      throw new ValidationError(`${label}.mode must be "wait" or "auto"`);
    }
    out.mode = raw.mode as CheckpointMode;
  }
  for (const key of CHECKPOINT_NUM_KEYS) {
    const v = raw[key];
    if (v === undefined) continue;
    const { min, max } = CHECKPOINT_BOUNDS[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      throw new ValidationError(`${label}.${key} must be an integer ${min}–${max}`);
    }
    out[key] = v;
  }
  return out;
}

/** Lenient on-disk parse: bad fields fall back to defaults. */
export function parseCheckpointPolicy(raw: unknown): CheckpointPolicy {
  const out: CheckpointPolicy = { ...DEFAULT_CHECKPOINT_POLICY };
  if (!isPlainObject(raw)) return out;
  if (raw.mode === "wait" || raw.mode === "auto") out.mode = raw.mode;
  for (const key of CHECKPOINT_NUM_KEYS) {
    const v = raw[key];
    const { min, max } = CHECKPOINT_BOUNDS[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max) out[key] = v;
  }
  return out;
}

/** Runner default with the job's override on top. */
export function resolveCheckpointPolicy(
  settingsPolicy: CheckpointPolicy | undefined,
  jobPolicy: Partial<CheckpointPolicy> | undefined,
): CheckpointPolicy {
  return { ...parseCheckpointPolicy(settingsPolicy), ...(jobPolicy ?? {}) };
}
