import { readFile, mkdir, rename, writeFile, access } from "node:fs/promises";
import { parseDocsSettings, type ParsedDocsSettings } from "./docs-settings.js";
import path from "node:path";
import type { RunnerConfig } from "./config.js";
import { notifySettingsFile, runnerSettingsFile } from "./paths.js";
import {
  BUILTIN_ARENA_CANDIDATES,
  BUILTIN_DEFAULT_MAX_ROUNDS,
  BUILTIN_CHALLENGER_MODEL,
  BUILTIN_FIX_MODEL,
  BUILTIN_REREVIEW_MODEL,
  DEFAULT_WATCHDOG,
  MAX_ACTIVE_JOBS_DEFAULT,
  ARENA_CANDIDATES_MAX,
  ARENA_CANDIDATES_MIN,
  MAX_ACTIVE_JOBS_MAX,
  MAX_ACTIVE_JOBS_MIN,
  MAX_ROUNDS_MAX,
  MAX_ROUNDS_MIN,
  parseBoundedInt,
  parseWatchdogPolicy,
} from "./runner-policy.js";
import { normalizeStageModels } from "./job-models.js";
import type { CheckpointPolicy, FollowUpTarget, ReviewOutput } from "./types.js";
import { TOKEN_BUDGET_MAX, TOKEN_BUDGET_MIN } from "./token-budget.js";
import {
  DEFAULT_CHECKPOINT_POLICY,
  parseCheckpointPolicy,
  DEFAULT_WEBHOOK_SETTINGS,
  mergeWebhookSettings,
  parseWebhookSettings,
  toPublicWebhookSettings,
  type WebhookSettings,
  type WebhookSettingsPatch,
  type WebhookSettingsPublic,
} from "./notify-config.js";
import {
  validateArenaCandidates,
  validateDefaultMaxRounds,
  validateMaxActiveJobs,
  validateWatchdogPatch,
} from "./settings-validation.js";

export type DriverKind =
  "cursor-agent" | "claude-code" | "local-model" | "openai-compatible" | "custom";

export type OpenAiCompatibleSettings = {
  /** Default: "fallback" */
  onError: "fallback" | "fail";
  /** Per unique endpoint URL, default 1 */
  maxConcurrent: number;
  /** Prompt budget in tokens, default 16384 */
  contextLimit: number;
};

export const DEFAULT_OPENAI_COMPATIBLE: OpenAiCompatibleSettings = {
  onError: "fallback",
  maxConcurrent: 1,
  contextLimit: 16_384,
};

export type StageDriverDefaults = {
  build?: string | null;
  review?: string | null;
  rereview?: string | null;
  fix?: string | null;
  challenger?: string | null;
};

export type DriverEntry = {
  id: string;
  kind: DriverKind;
  /** CLI binary name or path */
  binary?: string | null;
  /** HTTP base URL for local-model style drivers */
  endpoint?: string | null;
  notes?: string | null;
  /** Masked on public API read-back */
  apiKey?: string | null;
};

export type StageModelDefaults = {
  build: string | null;
  review: string | null;
  /** Review round 2+. `auto` on drivers that support it; otherwise the review model. */
  rereview: string | null;
  fix: string | null;
  /** Adversarial challenger review model (#249); defaults differ from `review` when possible. */
  challenger: string | null;
};

export type NotifyEventSettings = {
  onFailed: boolean;
  onStuck: boolean;
  onWatchdogExhausted: boolean;
  /** Email when a job is interrupted (worker died, reboot); default on (#277). */
  onInterrupted: boolean;
  /** Email when a job is stopped on request; default off (#277). */
  onStopped: boolean;
};

export type RunnerSettings = {
  version: 1 | 2;
  /** Set true after first explicit save from setup (or migration). */
  configured: boolean;
  /** Monotonic revision for optimistic concurrent-save detection. */
  settingsRevision: number;
  notify: {
    enabled: boolean;
    recipient: string | null;
  };
  notifyEvents: NotifyEventSettings;
  defaultModel: string | null;
  defaultDriver: string | null;
  defaultMaxRounds: number;
  stageModels: StageModelDefaults;
  /** Per-stage agent driver overrides (#299). null/omit = use job default driver. */
  stageDrivers: StageDriverDefaults;
  openAiCompatible: OpenAiCompatibleSettings;
  watchdog: ReturnType<typeof parseWatchdogPolicy>;
  maxActiveJobs: number;
  /**
   * On `serve` startup, resume jobs left `interrupted` by `worker_exit` when their worktree
   * still exists. One attempt per job per boot.
   */
  autoContinueOnBoot: boolean;
  /** null or "auto" = detect repository default branch; otherwise explicit git ref. */
  defaultBaseBranch: string | null;
  /** Display-only hint; server may still bind from env. */
  hostBindHint: string | null;
  drivers: DriverEntry[];
  /** Reserved for docs presets — opaque bag. */
  jobTypes: Record<string, unknown>;
  presets: Record<string, unknown>;
  /**
   * When true, run a second challenger model after the primary reviewer (#249).
   * Costs an extra review pass; off by default.
   */
  interrogateReview: boolean;
  /**
   * When true, fan out N parallel implement candidates then synthesize one branch (#250).
   * Multiplies build-stage cost; off by default.
   */
  arenaImplement: boolean;
  /** Default N when arena is on (#250). */
  arenaCandidates: number;
  /**
   * gh account per GitHub owner or `owner/repo` (#274), e.g. `{"southline-tech": "ccc-radiancelux"}`.
   * Unmapped repos auto-detect the first stored gh account with access.
   */
  githubAccounts: Record<string, string>;
  /** Default webhook for job notify events (#277); a job's own `notify` wins. */
  webhook: WebhookSettings;
  /** What happens at the round cap (#277): wait for a PM, or auto-continue within a ceiling. */
  checkpointPolicy: CheckpointPolicy;
  /**
   * Default token budget per job (#280; total tokens incl. cache). null = no budget. A job over
   * budget pauses at `budget_exceeded` after its current stage; continue_job raises it.
   */
  tokenBudget: number | null;
  /** Scoped review mode default (#280); off by default. */
  scopedReview: ScopedReviewSettings;
  /**
   * Default review output: `pr` posts the review on the PR (default); `local` keeps review
   * feedback in runner state and hands it to the fixer directly, never writing to GitHub.
   */
  reviewOutput: ReviewOutput;
};

export type ScopedReviewSettings = {
  enabled: boolean;
  /** `issue`: open a GitHub issue per follow-up (plus a PR comment); `comment`: PR comment only. */
  followUpTarget: FollowUpTarget;
};

export const DEFAULT_SCOPED_REVIEW: ScopedReviewSettings = {
  enabled: false,
  followUpTarget: "comment",
};

/** Settings value: positive integer in range, or null for none (0 / null / "" clear it). */
export function parseTokenBudget(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "" || raw === 0) return null;
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return null;
  return Math.min(TOKEN_BUDGET_MAX, Math.max(TOKEN_BUDGET_MIN, Math.floor(n)));
}

export function parseScopedReviewSettings(raw: unknown): ScopedReviewSettings {
  const o =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    enabled: typeof o.enabled === "boolean" ? o.enabled : DEFAULT_SCOPED_REVIEW.enabled,
    followUpTarget:
      o.followUpTarget === "issue" || o.followUpTarget === "comment"
        ? o.followUpTarget
        : DEFAULT_SCOPED_REVIEW.followUpTarget,
  };
}

export type DriverEntryPublic = Omit<DriverEntry, "apiKey"> & {
  apiKeyMasked: string | null;
  hasApiKey: boolean;
};

export type RunnerSettingsPublic = Omit<RunnerSettings, "drivers" | "webhook"> & {
  /** Secret and header values never leave the runner. */
  webhook: WebhookSettingsPublic;
  dataDirNote: string;
  envDefaultModel: string;
  envDefaultFixModel: string;
  envHostBind: string;
  resendConfigured: boolean;
  envFallbackRecipient: string | null;
  effectiveDefaultMaxRounds: number;
  drivers: DriverEntryPublic[];
  docsSettings: ParsedDocsSettings;
  envDefaultCodeRepoPath: string | null;
  /** `PRGENIE_RUNNER_DRY_RUN` at serve/MCP start — default for dashboard dry-run checkbox. */
  envDryRunDefault: boolean;
  /** Documented nice-to-haves (not implemented as persistent knobs). */
  policyNotes: {
    ciPollIntervalMs: number;
    mergedHideAfterMs: number;
    worktreeCleanupGraceMs: number | null;
    logRetention: string;
  };
};

const DEFAULT_DRIVERS: DriverEntry[] = [
  {
    id: "cursor-agent",
    kind: "cursor-agent",
    binary: "cursor-agent",
    notes: "Default Cursor agent CLI",
  },
  {
    id: "claude-code",
    kind: "claude-code",
    binary: "claude",
    notes: "Claude Code CLI (-p prompt, --output-format stream-json when supported)",
  },
  {
    id: "local-model",
    kind: "local-model",
    binary: "ollama",
    endpoint: "http://127.0.0.1:11434",
    notes: "Local Ollama; model from job or defaultModel",
  },
  {
    id: "openai-compatible",
    kind: "openai-compatible",
    endpoint: null,
    apiKey: null,
    notes: "Opt-in OpenAI-compatible server (llama-server, Ollama /v1, LM Studio, vLLM)",
  },
];

const DEFAULT_NOTIFY_EVENTS: NotifyEventSettings = {
  onFailed: true,
  onStuck: true,
  onWatchdogExhausted: true,
  onInterrupted: true,
  onStopped: false,
};

const DEFAULT_STAGE_MODELS: StageModelDefaults = {
  build: null,
  review: null,
  rereview: BUILTIN_REREVIEW_MODEL,
  fix: BUILTIN_FIX_MODEL,
  challenger: BUILTIN_CHALLENGER_MODEL,
};

const DEFAULT: RunnerSettings = {
  version: 2,
  configured: false,
  settingsRevision: 0,
  notify: { enabled: false, recipient: null },
  notifyEvents: { ...DEFAULT_NOTIFY_EVENTS },
  defaultModel: null,
  defaultDriver: "cursor-agent",
  defaultMaxRounds: BUILTIN_DEFAULT_MAX_ROUNDS,
  stageModels: { ...DEFAULT_STAGE_MODELS },
  stageDrivers: {},
  openAiCompatible: { ...DEFAULT_OPENAI_COMPATIBLE },
  watchdog: { ...DEFAULT_WATCHDOG },
  maxActiveJobs: MAX_ACTIVE_JOBS_DEFAULT,
  autoContinueOnBoot: true,
  defaultBaseBranch: null,
  hostBindHint: null,
  drivers: DEFAULT_DRIVERS,
  jobTypes: {},
  presets: {},
  interrogateReview: false,
  arenaImplement: false,
  arenaCandidates: BUILTIN_ARENA_CANDIDATES,
  githubAccounts: {},
  webhook: {
    ...DEFAULT_WEBHOOK_SETTINGS,
    headers: {},
    events: [...DEFAULT_WEBHOOK_SETTINGS.events],
  },
  checkpointPolicy: { ...DEFAULT_CHECKPOINT_POLICY },
  tokenBudget: null,
  scopedReview: { ...DEFAULT_SCOPED_REVIEW },
  reviewOutput: "pr",
};

function parseNotifyEvents(raw: Partial<NotifyEventSettings> | undefined): NotifyEventSettings {
  return {
    onFailed: raw?.onFailed !== undefined ? Boolean(raw.onFailed) : DEFAULT_NOTIFY_EVENTS.onFailed,
    onStuck: raw?.onStuck !== undefined ? Boolean(raw.onStuck) : DEFAULT_NOTIFY_EVENTS.onStuck,
    onWatchdogExhausted:
      raw?.onWatchdogExhausted !== undefined
        ? Boolean(raw.onWatchdogExhausted)
        : DEFAULT_NOTIFY_EVENTS.onWatchdogExhausted,
    onInterrupted:
      raw?.onInterrupted !== undefined
        ? Boolean(raw.onInterrupted)
        : DEFAULT_NOTIFY_EVENTS.onInterrupted,
    onStopped:
      raw?.onStopped !== undefined ? Boolean(raw.onStopped) : DEFAULT_NOTIFY_EVENTS.onStopped,
  };
}

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const { writeJsonFile } = await import("./json-file.js");
  await writeJsonFile(filePath, value);
}

function normalizeDriverEntry(raw: Partial<DriverEntry>): DriverEntry | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const kind = (raw.kind ?? "custom") as DriverKind;
  return {
    id,
    kind,
    binary: typeof raw.binary === "string" ? raw.binary.trim() || null : (raw.binary ?? null),
    endpoint:
      typeof raw.endpoint === "string" ? raw.endpoint.trim() || null : (raw.endpoint ?? null),
    notes: typeof raw.notes === "string" ? raw.notes.trim() || null : (raw.notes ?? null),
    apiKey: typeof raw.apiKey === "string" ? raw.apiKey.trim() || null : (raw.apiKey ?? null),
  };
}

function mergeDrivers(existing: DriverEntry[], patch: DriverEntry[] | undefined): DriverEntry[] {
  if (!patch?.length) return existing.length ? existing : [...DEFAULT_DRIVERS];
  const byId = new Map(existing.map((d) => [d.id, d]));
  for (const entry of patch) {
    const norm = normalizeDriverEntry(entry);
    if (!norm) continue;
    const prev = byId.get(norm.id);
    if (prev && norm.apiKey == null && prev.apiKey) {
      norm.apiKey = prev.apiKey;
    }
    byId.set(norm.id, norm);
  }
  return [...byId.values()];
}

/** Unset build/review stay null so they keep inheriting `defaultModel`. Omitted fix and rereview default to `auto`. */
function parseStageModels(raw: Partial<RunnerSettings>): StageModelDefaults {
  const stage = normalizeStageModels(raw.stageModels);
  if (raw.stageModels?.fix === undefined) stage.fix = DEFAULT_STAGE_MODELS.fix;
  if (raw.stageModels?.rereview === undefined) stage.rereview = DEFAULT_STAGE_MODELS.rereview;
  if (raw.stageModels?.challenger === undefined) stage.challenger = DEFAULT_STAGE_MODELS.challenger;
  return stage;
}

export function normalizeStageDrivers(
  raw: Partial<StageDriverDefaults> | undefined,
): StageDriverDefaults {
  const out: StageDriverDefaults = {};
  const keys = ["build", "review", "rereview", "fix", "challenger"] as const;
  for (const key of keys) {
    const v = raw?.[key];
    if (v === undefined) continue;
    if (v === null || (typeof v === "string" && !v.trim())) {
      out[key] = null;
      continue;
    }
    if (typeof v === "string" && v.trim()) out[key] = v.trim();
  }
  return out;
}

function parseOpenAiCompatibleSettings(raw: unknown): OpenAiCompatibleSettings {
  const o =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const onError = o.onError === "fail" ? "fail" : "fallback";
  const maxConcurrent =
    typeof o.maxConcurrent === "number" && o.maxConcurrent >= 1
      ? Math.min(32, Math.floor(o.maxConcurrent))
      : DEFAULT_OPENAI_COMPATIBLE.maxConcurrent;
  const contextLimit =
    typeof o.contextLimit === "number" && o.contextLimit >= 1024
      ? Math.min(1_000_000, Math.floor(o.contextLimit))
      : DEFAULT_OPENAI_COMPATIBLE.contextLimit;
  return { onError, maxConcurrent, contextLimit };
}

/** Lenient on-disk parse: one hand-edited bad value must not reset every other setting. */
function parseSettings(raw: Partial<RunnerSettings>): RunnerSettings {
  const version = raw.version === 2 || raw.defaultMaxRounds !== undefined ? 2 : 1;
  const stageModels = parseStageModels(raw);
  return {
    version: version === 2 ? 2 : 1,
    configured: Boolean(raw.configured),
    settingsRevision:
      typeof raw.settingsRevision === "number" && Number.isFinite(raw.settingsRevision)
        ? Math.max(0, Math.trunc(raw.settingsRevision))
        : raw.configured
          ? 1
          : 0,
    notify: {
      enabled: Boolean(raw.notify?.enabled),
      recipient:
        typeof raw.notify?.recipient === "string" && raw.notify.recipient.trim()
          ? raw.notify.recipient.trim()
          : null,
    },
    notifyEvents: parseNotifyEvents(raw.notifyEvents),
    defaultModel:
      typeof raw.defaultModel === "string" && raw.defaultModel.trim()
        ? raw.defaultModel.trim()
        : null,
    defaultDriver:
      typeof raw.defaultDriver === "string" && raw.defaultDriver.trim()
        ? raw.defaultDriver.trim()
        : "cursor-agent",
    defaultMaxRounds: parseBoundedInt(
      raw.defaultMaxRounds,
      BUILTIN_DEFAULT_MAX_ROUNDS,
      MAX_ROUNDS_MIN,
      MAX_ROUNDS_MAX,
    ),
    stageModels,
    stageDrivers: normalizeStageDrivers(raw.stageDrivers),
    openAiCompatible: parseOpenAiCompatibleSettings(raw.openAiCompatible),
    watchdog: parseWatchdogPolicy(raw.watchdog),
    maxActiveJobs: parseBoundedInt(
      raw.maxActiveJobs,
      MAX_ACTIVE_JOBS_DEFAULT,
      MAX_ACTIVE_JOBS_MIN,
      MAX_ACTIVE_JOBS_MAX,
    ),
    autoContinueOnBoot: typeof raw.autoContinueOnBoot === "boolean" ? raw.autoContinueOnBoot : true,
    defaultBaseBranch:
      typeof raw.defaultBaseBranch === "string" && raw.defaultBaseBranch.trim()
        ? raw.defaultBaseBranch.trim()
        : null,
    hostBindHint:
      typeof raw.hostBindHint === "string" && raw.hostBindHint.trim()
        ? raw.hostBindHint.trim()
        : null,
    drivers: mergeDrivers(
      Array.isArray(raw.drivers)
        ? raw.drivers
            .map((d) => normalizeDriverEntry(d as Partial<DriverEntry>))
            .filter((d): d is DriverEntry => d != null)
        : [],
      undefined,
    ),
    jobTypes:
      raw.jobTypes && typeof raw.jobTypes === "object" && !Array.isArray(raw.jobTypes)
        ? { ...(raw.jobTypes as Record<string, unknown>) }
        : {},
    presets:
      raw.presets && typeof raw.presets === "object" && !Array.isArray(raw.presets)
        ? { ...(raw.presets as Record<string, unknown>) }
        : {},
    interrogateReview: Boolean(raw.interrogateReview),
    arenaImplement: Boolean(raw.arenaImplement),
    arenaCandidates: parseBoundedInt(
      raw.arenaCandidates,
      BUILTIN_ARENA_CANDIDATES,
      ARENA_CANDIDATES_MIN,
      ARENA_CANDIDATES_MAX,
    ),
    githubAccounts: parseGithubAccounts(raw.githubAccounts),
    webhook: parseWebhookSettings(raw.webhook),
    checkpointPolicy: parseCheckpointPolicy(raw.checkpointPolicy),
    tokenBudget: parseTokenBudget(raw.tokenBudget),
    scopedReview: parseScopedReviewSettings(raw.scopedReview),
    reviewOutput: raw.reviewOutput === "local" ? "local" : "pr",
  };
}

/** Keeps only non-empty string → string entries; keys and values trimmed (#274). */
export function parseGithubAccounts(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (key && typeof v === "string" && v.trim()) out[key] = v.trim();
  }
  return out;
}

async function migrateNotifyFile(dataDir: string): Promise<RunnerSettings | null> {
  try {
    await access(notifySettingsFile(dataDir));
  } catch {
    return null;
  }
  try {
    const legacy = JSON.parse(await readFile(notifySettingsFile(dataDir), "utf8")) as {
      enabled?: boolean;
      recipient?: string | null;
    };
    const migrated = parseSettings({
      configured: true,
      notify: {
        enabled: Boolean(legacy.enabled),
        recipient:
          typeof legacy.recipient === "string" && legacy.recipient.trim()
            ? legacy.recipient.trim()
            : null,
      },
    });
    await atomicWriteJson(runnerSettingsFile(dataDir), migrated);
    return migrated;
  } catch {
    return null;
  }
}

export async function loadSettings(dataDir: string): Promise<RunnerSettings> {
  try {
    const raw = JSON.parse(
      await readFile(runnerSettingsFile(dataDir), "utf8"),
    ) as Partial<RunnerSettings>;
    return parseSettings(raw);
  } catch {
    const migrated = await migrateNotifyFile(dataDir);
    if (migrated) return migrated;
    return { ...DEFAULT, drivers: [...DEFAULT_DRIVERS] };
  }
}

export type SettingsPatch = {
  configured?: boolean;
  expectedRevision?: number;
  notify?: Partial<RunnerSettings["notify"]>;
  notifyEvents?: Partial<NotifyEventSettings>;
  defaultModel?: string | null;
  defaultDriver?: string | null;
  defaultMaxRounds?: number;
  stageModels?: Partial<StageModelDefaults>;
  stageDrivers?: Partial<StageDriverDefaults>;
  openAiCompatible?: Partial<OpenAiCompatibleSettings>;
  watchdog?: Partial<RunnerSettings["watchdog"]>;
  maxActiveJobs?: number;
  autoContinueOnBoot?: boolean;
  defaultBaseBranch?: string | null;
  hostBindHint?: string | null;
  drivers?: DriverEntry[];
  jobTypes?: Record<string, unknown>;
  presets?: Record<string, unknown>;
  interrogateReview?: boolean;
  arenaImplement?: boolean;
  arenaCandidates?: number;
  /** Replaces the whole map (#274). */
  githubAccounts?: Record<string, string>;
  /** Default webhook (#277); see {@link WebhookSettingsPatch}. */
  webhook?: WebhookSettingsPatch;
  /** Merged over the current policy (#277). */
  checkpointPolicy?: Partial<CheckpointPolicy>;
  /** Default job token budget (#280); null or 0 clears it. */
  tokenBudget?: number | null;
  /** Merged over the current scoped review settings (#280). */
  scopedReview?: Partial<ScopedReviewSettings>;
  /** Default review output (`pr` | `local`). */
  reviewOutput?: ReviewOutput;
};

export class SettingsConflictError extends Error {
  constructor() {
    super("settings changed on disk; reload and retry");
    this.name = "SettingsConflictError";
  }
}

function mergeStageModels(
  current: StageModelDefaults,
  patch: Partial<StageModelDefaults> | undefined,
): StageModelDefaults {
  if (!patch) return current;
  return normalizeStageModels({
    build: patch.build !== undefined ? patch.build : current.build,
    review: patch.review !== undefined ? patch.review : current.review,
    rereview: patch.rereview !== undefined ? patch.rereview : current.rereview,
    fix: patch.fix !== undefined ? patch.fix : current.fix,
    challenger: patch.challenger !== undefined ? patch.challenger : current.challenger,
  });
}

function shallowMergeJobTypes(
  current: Record<string, unknown>,
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!patch) return current;
  return { ...current, ...patch };
}

export async function saveSettings(dataDir: string, patch: SettingsPatch): Promise<RunnerSettings> {
  const current = await loadSettings(dataDir);
  if (patch.expectedRevision !== undefined && patch.expectedRevision !== current.settingsRevision) {
    throw new SettingsConflictError();
  }
  const next = parseSettings({
    ...current,
    version: 2,
    configured: patch.configured !== undefined ? Boolean(patch.configured) : true,
    settingsRevision: current.settingsRevision + 1,
    notify: {
      enabled:
        patch.notify?.enabled !== undefined
          ? Boolean(patch.notify.enabled)
          : current.notify.enabled,
      recipient:
        patch.notify?.recipient !== undefined
          ? patch.notify.recipient?.trim() || null
          : current.notify.recipient,
    },
    notifyEvents: {
      ...current.notifyEvents,
      ...(patch.notifyEvents ?? {}),
    },
    defaultModel:
      patch.defaultModel !== undefined ? patch.defaultModel?.trim() || null : current.defaultModel,
    defaultDriver:
      patch.defaultDriver !== undefined
        ? patch.defaultDriver?.trim() || "cursor-agent"
        : current.defaultDriver,
    defaultMaxRounds:
      patch.defaultMaxRounds !== undefined
        ? validateDefaultMaxRounds(patch.defaultMaxRounds)
        : current.defaultMaxRounds,
    stageModels: mergeStageModels(current.stageModels, patch.stageModels),
    stageDrivers:
      patch.stageDrivers !== undefined
        ? normalizeStageDrivers({ ...current.stageDrivers, ...patch.stageDrivers })
        : current.stageDrivers,
    openAiCompatible:
      patch.openAiCompatible !== undefined
        ? parseOpenAiCompatibleSettings({ ...current.openAiCompatible, ...patch.openAiCompatible })
        : current.openAiCompatible,
    watchdog:
      patch.watchdog !== undefined
        ? parseWatchdogPolicy({ ...current.watchdog, ...validateWatchdogPatch(patch.watchdog) })
        : current.watchdog,
    maxActiveJobs:
      patch.maxActiveJobs !== undefined
        ? validateMaxActiveJobs(patch.maxActiveJobs, current.maxActiveJobs)
        : current.maxActiveJobs,
    autoContinueOnBoot:
      patch.autoContinueOnBoot !== undefined
        ? patch.autoContinueOnBoot
        : current.autoContinueOnBoot,
    defaultBaseBranch:
      patch.defaultBaseBranch !== undefined
        ? patch.defaultBaseBranch?.trim() || null
        : current.defaultBaseBranch,
    hostBindHint:
      patch.hostBindHint !== undefined ? patch.hostBindHint?.trim() || null : current.hostBindHint,
    drivers:
      patch.drivers !== undefined ? mergeDrivers(current.drivers, patch.drivers) : current.drivers,
    jobTypes:
      patch.jobTypes !== undefined
        ? shallowMergeJobTypes(current.jobTypes, patch.jobTypes)
        : current.jobTypes,
    presets:
      patch.presets !== undefined ? { ...current.presets, ...patch.presets } : current.presets,
    interrogateReview:
      patch.interrogateReview !== undefined
        ? Boolean(patch.interrogateReview)
        : current.interrogateReview,
    arenaImplement:
      patch.arenaImplement !== undefined ? Boolean(patch.arenaImplement) : current.arenaImplement,
    arenaCandidates:
      patch.arenaCandidates !== undefined
        ? validateArenaCandidates(patch.arenaCandidates)
        : current.arenaCandidates,
    githubAccounts:
      patch.githubAccounts !== undefined
        ? parseGithubAccounts(patch.githubAccounts)
        : current.githubAccounts,
    webhook: mergeWebhookSettings(current.webhook, patch.webhook),
    checkpointPolicy: { ...current.checkpointPolicy, ...(patch.checkpointPolicy ?? {}) },
    tokenBudget:
      patch.tokenBudget !== undefined ? parseTokenBudget(patch.tokenBudget) : current.tokenBudget,
    scopedReview: { ...current.scopedReview, ...(patch.scopedReview ?? {}) },
    reviewOutput:
      patch.reviewOutput === "local" || patch.reviewOutput === "pr"
        ? patch.reviewOutput
        : current.reviewOutput,
  });
  await atomicWriteJson(runnerSettingsFile(dataDir), next);
  return next;
}

export function resolveDefaultMaxRounds(settings: RunnerSettings): number {
  return settings.defaultMaxRounds;
}

export function maskSecret(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const v = value.trim();
  if (v.length <= 4) return "••••";
  return `${"•".repeat(Math.min(8, v.length - 4))}${v.slice(-4)}`;
}

export function toPublicSettings(
  config: RunnerConfig,
  settings: RunnerSettings,
): RunnerSettingsPublic {
  return {
    ...settings,
    dataDirNote: config.dataDir,
    envDefaultModel: config.defaultModel,
    envDefaultFixModel: BUILTIN_FIX_MODEL,
    envHostBind: `${config.host}:${config.port}`,
    resendConfigured: Boolean(config.resendApiKey),
    envFallbackRecipient: config.notifyEmail,
    effectiveDefaultMaxRounds: resolveDefaultMaxRounds(settings),
    policyNotes: {
      ciPollIntervalMs: 45_000,
      mergedHideAfterMs: 60 * 60 * 1000,
      worktreeCleanupGraceMs: null,
      logRetention: "disabled (no automatic deletion)",
    },
    drivers: settings.drivers.map((d) => ({
      id: d.id,
      kind: d.kind,
      binary: d.binary ?? null,
      endpoint: d.endpoint ?? null,
      notes: d.notes ?? null,
      hasApiKey: Boolean(d.apiKey),
      apiKeyMasked: maskSecret(d.apiKey),
    })),
    docsSettings: parseDocsSettings(settings),
    envDefaultCodeRepoPath: config.defaultCodeRepoPath,
    envDryRunDefault: config.dryRun,
    webhook: toPublicWebhookSettings(settings.webhook),
  };
}

export function resolveDefaultModel(config: RunnerConfig, settings: RunnerSettings): string {
  return settings.defaultModel?.trim() || config.defaultModel;
}

export function resolveDefaultDriverId(settings: RunnerSettings): string {
  return settings.defaultDriver?.trim() || "cursor-agent";
}

export function findDriverEntry(settings: RunnerSettings, driverId: string): DriverEntry | null {
  const id = driverId.trim();
  const fromList = settings.drivers.find((d) => d.id === id);
  if (fromList) return fromList;
  if (id === "cursor-agent") return DEFAULT_DRIVERS[0];
  if (id === "claude-code") return DEFAULT_DRIVERS[1];
  if (id === "local-model") return DEFAULT_DRIVERS[2];
  if (id === "openai-compatible") return DEFAULT_DRIVERS[3];
  return null;
}
