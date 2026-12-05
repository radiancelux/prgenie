import { baseBranchName } from "./base-branch.js";
import {
  ARENA_CANDIDATES_MAX,
  ARENA_CANDIDATES_MIN,
  BUILTIN_ARENA_CANDIDATES,
  BUILTIN_DEFAULT_MAX_ROUNDS,
  MAX_ACTIVE_JOBS_MAX,
  MAX_ACTIVE_JOBS_MIN,
  MAX_ROUNDS_MAX,
  MAX_ROUNDS_MIN,
  WATCHDOG_INACTIVITY_MS_MAX,
  WATCHDOG_INACTIVITY_MS_MIN,
  WATCHDOG_RECOVERY_ATTEMPTS_MAX,
  WATCHDOG_RECOVERY_ATTEMPTS_MIN,
  WATCHDOG_STAGE_CAP_MS_MAX,
  WATCHDOG_STAGE_CAP_MS_MIN,
  parseWatchdogPolicy,
  type WatchdogPolicy,
} from "./runner-policy.js";
import { driverSupportsAuto } from "./job-models.js";
import type { ContinueJobArgs, JobProfile, StartJobArgs } from "./types.js";
import type {
  DriverEntry,
  NotifyEventSettings,
  SettingsPatch,
  StageDriverDefaults,
  StageModelDefaults,
} from "./settings.js";
import { driverKindHasImplementation } from "./drivers/built-in.js";
import { findDriverEntry } from "./settings.js";
import { ValidationError } from "./validation-error.js";
import { TOKEN_BUDGET_MAX, TOKEN_BUDGET_MIN } from "./token-budget.js";
import {
  validateCheckpointPolicy,
  validateJobNotify,
  validateWebhookPatch,
} from "./notify-config.js";

export { ValidationError };

const JOB_PROFILES: readonly JobProfile[] = ["code", "docs", "compute"];
const DOCS_TEMPLATES: readonly NonNullable<StartJobArgs["docsTemplate"]>[] = [
  "marketing",
  "policy",
  "research",
];
const STAGE_MODEL_KEYS: readonly (keyof StageModelDefaults)[] = [
  "build",
  "review",
  "rereview",
  "fix",
  "challenger",
];
const NOTIFY_EVENT_KEYS: readonly (keyof NotifyEventSettings)[] = [
  "onFailed",
  "onStuck",
  "onWatchdogExhausted",
  "onInterrupted",
  "onStopped",
];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function validateBoundedInt(n: unknown, label: string, min: number, max: number): number {
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new ValidationError(`${label} must be a finite number`);
  }
  const v = Math.trunc(n);
  if (v < min || v > max) {
    throw new ValidationError(`${label} must be between ${min} and ${max}`);
  }
  return v;
}

function optionalString(raw: Record<string, unknown>, key: string): string | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new ValidationError(`${key} must be a string`);
  return v;
}

function optionalBoolean(raw: Record<string, unknown>, key: string): boolean | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new ValidationError(`${key} must be a boolean`);
  return v;
}

function optionalEnum<T extends string>(
  raw: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const v = raw[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || !allowed.includes(v as T)) {
    throw new ValidationError(`${key} must be one of: ${allowed.join(", ")}`);
  }
  return v as T;
}

export const MAX_TICKET_URLS = 10;

/** Extra tickets for one job; only http(s) links, since the dashboard renders them as hrefs. */
export function validateTicketUrls(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((u) => typeof u !== "string")) {
    throw new ValidationError("ticketUrls must be an array of strings");
  }
  const urls = [...new Set((raw as string[]).map((u) => u.trim()).filter(Boolean))];
  if (urls.length > MAX_TICKET_URLS) {
    throw new ValidationError(`ticketUrls allows at most ${MAX_TICKET_URLS} entries`);
  }
  if (urls.some((u) => !/^https?:\/\/\S+$/i.test(u))) {
    throw new ValidationError("ticketUrls entries must be http(s) URLs");
  }
  return urls.length ? urls : undefined;
}

export function validateMaxRounds(n: unknown): number | undefined {
  if (n === undefined || n === null) return undefined;
  return validateBoundedInt(n, "maxRounds", MAX_ROUNDS_MIN, MAX_ROUNDS_MAX);
}

export function validateArenaCandidates(n: unknown): number {
  if (n === undefined || n === null) return BUILTIN_ARENA_CANDIDATES;
  return validateBoundedInt(n, "arenaCandidates", ARENA_CANDIDATES_MIN, ARENA_CANDIDATES_MAX);
}

export function validateArenaCandidateModels(
  raw: unknown,
  candidateCount: number,
): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((m) => typeof m !== "string")) {
    throw new ValidationError("arenaCandidateModels must be an array of strings");
  }
  const trimmed = raw.map((m) => m.trim()).filter(Boolean);
  if (trimmed.length > candidateCount) {
    throw new ValidationError(
      `arenaCandidateModels has ${trimmed.length} entries but arenaCandidates is ${candidateCount}`,
    );
  }
  return trimmed.length ? trimmed : undefined;
}

/**
 * Token budget (#280): a whole number of tokens in [TOKEN_BUDGET_MIN, TOKEN_BUDGET_MAX], or 0 /
 * null for none. Returns undefined when absent.
 */
export function validateTokenBudget(n: unknown, key = "tokenBudget"): number | null | undefined {
  if (n === undefined) return undefined;
  if (n === null || n === 0) return null;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
    throw new ValidationError(`${key} must be a whole number of tokens (0 or null for none)`);
  }
  if (n < TOKEN_BUDGET_MIN || n > TOKEN_BUDGET_MAX) {
    throw new ValidationError(
      `${key} must be between ${TOKEN_BUDGET_MIN} and ${TOKEN_BUDGET_MAX} (0 or null for none)`,
    );
  }
  return n;
}

const FOLLOW_UP_TARGETS = ["issue", "comment"] as const;
const REVIEW_OUTPUTS = ["pr", "local"] as const;

export function validateScopedReviewPatch(raw: unknown): Partial<{
  enabled: boolean;
  followUpTarget: "issue" | "comment";
}> {
  if (!isPlainObject(raw)) throw new ValidationError("scopedReview must be an object");
  const out: Partial<{ enabled: boolean; followUpTarget: "issue" | "comment" }> = {};
  const enabled = optionalBoolean(raw, "enabled");
  if (enabled !== undefined) out.enabled = enabled;
  const target = optionalEnum(raw, "followUpTarget", FOLLOW_UP_TARGETS);
  if (target) out.followUpTarget = target;
  return out;
}

export function validateExtraRounds(n: unknown): number {
  if (n === undefined || n === null) return 1;
  // 0 retries within the existing maxRounds budget (prepareJobContinue enforces remaining rounds).
  return validateBoundedInt(n, "extraRounds", 0, MAX_ROUNDS_MAX);
}

/**
 * Validator for continue_job / POST /api/jobs/:id/continue (parity with MCP).
 */
export function normalizeContinueJobArgs(raw: Record<string, unknown>): ContinueJobArgs {
  const idRaw = raw.id;
  if (idRaw !== undefined && idRaw !== null && typeof idRaw !== "string") {
    throw new ValidationError("id must be a string");
  }
  let id = typeof idRaw === "string" ? idRaw.trim() : "";
  if (!id && typeof raw.jobId === "string") id = raw.jobId.trim();
  if (!id) throw new ValidationError("id is required");

  const prompt = optionalString(raw, "prompt");
  const promptFile = optionalString(raw, "promptFile");
  const modelRaw = optionalString(raw, "model");
  // Absent stays absent: the default depends on the job (fix round vs. pre-PR build resume).
  const extraRounds =
    raw.extraRounds === undefined || raw.extraRounds === null
      ? undefined
      : validateExtraRounds(raw.extraRounds);

  const model = modelRaw?.trim() || undefined;
  if (model === "auto") {
    const driver = validateDriverId(raw.driver) ?? "cursor-agent";
    if (!driverSupportsAuto(driver)) {
      throw new ValidationError(`model "auto" is not supported for driver ${driver}`);
    }
  }

  const tokenBudget = validateTokenBudget(raw.tokenBudget);
  const args: ContinueJobArgs = { id, prompt, promptFile, extraRounds, model };
  if (tokenBudget !== undefined) args.tokenBudget = tokenBudget ?? 0;
  return args;
}

export function assertContinueMaxRounds(jobMaxRounds: number, extraRounds: number): void {
  const next = jobMaxRounds + extraRounds;
  if (next > MAX_ROUNDS_MAX) {
    throw new ValidationError(
      `maxRounds would exceed ${MAX_ROUNDS_MAX} (${jobMaxRounds} + ${extraRounds})`,
    );
  }
}

export function validateDriverId(driver: unknown): string | undefined {
  if (driver === undefined || driver === null || driver === "") return undefined;
  if (typeof driver !== "string") {
    throw new ValidationError("driver must be a string");
  }
  const id = driver.trim();
  if (!id) return undefined;
  return id;
}

export function validateDriverIdConfigured(
  settings: import("./settings.js").RunnerSettings,
  driver: unknown,
  label = "driver",
): string | undefined {
  const id = validateDriverId(driver);
  if (!id) return undefined;
  const entry = findDriverEntry(settings, id);
  if (!entry || !driverKindHasImplementation(entry.kind)) {
    throw new ValidationError(`${label} must be a configured driver id with an implementation`);
  }
  return id;
}

export function validateStageModel(
  model: unknown,
  driverId: string,
  label: string,
): string | undefined {
  if (model === undefined || model === null || model === "") return undefined;
  if (typeof model !== "string") {
    throw new ValidationError(`stageModels.${label} must be a string`);
  }
  const m = model.trim();
  if (!m) return undefined;
  if (m === "auto" && !driverSupportsAuto(driverId)) {
    throw new ValidationError(`${label} model "auto" is not supported for driver ${driverId}`);
  }
  return m;
}

/**
 * Single validator for job start input (HTTP POST /api/jobs, MCP start_job, engine.startJob).
 * Every bounded/enum field is checked here so no caller can bypass it.
 */
export type NormalizeStartJobOptions = { defaultDryRun?: boolean };

export function normalizeStartJobArgs(
  raw: Record<string, unknown>,
  opts: NormalizeStartJobOptions = {},
): StartJobArgs {
  const branchRaw = raw.branch;
  if (branchRaw !== undefined && branchRaw !== null && typeof branchRaw !== "string") {
    throw new ValidationError("branch must be a string");
  }
  const branch = typeof branchRaw === "string" ? branchRaw.trim() : "";
  if (!branch) throw new ValidationError("branch is required");

  const repoPath = optionalString(raw, "repoPath");
  const remote = optionalString(raw, "remote");
  const promptFile = optionalString(raw, "promptFile");
  const reviewPromptFile = optionalString(raw, "reviewPromptFile");
  const fixPromptFile = optionalString(raw, "fixPromptFile");
  const modelRaw = optionalString(raw, "model");
  const ticketUrl = optionalString(raw, "ticketUrl");
  const ticketUrls = validateTicketUrls(raw.ticketUrls);
  const linearIssue = optionalString(raw, "linearIssue");
  const title = optionalString(raw, "title");
  const dryRun = optionalBoolean(raw, "dryRun");
  const expectPr = optionalBoolean(raw, "expectPr");
  const baseRaw = optionalString(raw, "base");
  let base: string | undefined;
  if (baseRaw?.trim()) {
    base = baseBranchName(baseRaw) ?? undefined;
    if (!base) throw new ValidationError("base must be a branch name (e.g. develop)");
  }
  const interrogateReview = optionalBoolean(raw, "interrogateReview");
  const arenaImplement = optionalBoolean(raw, "arenaImplement");
  const arenaCandidatesRaw = raw.arenaCandidates;
  const maxRounds = validateMaxRounds(raw.maxRounds);
  const driver = validateDriverId(raw.driver);
  const jobType = optionalEnum(raw, "jobType", JOB_PROFILES);
  const profile = optionalEnum(raw, "profile", JOB_PROFILES);
  const docsTemplate = optionalEnum(raw, "docsTemplate", DOCS_TEMPLATES);
  const notify = validateJobNotify(raw.notify, raw.callbackUrl);
  const checkpointPolicy =
    raw.checkpointPolicy === undefined || raw.checkpointPolicy === null
      ? undefined
      : validateCheckpointPolicy(raw.checkpointPolicy);

  const tokenBudget = validateTokenBudget(raw.tokenBudget);
  const scopedReview = optionalBoolean(raw, "scopedReview");
  const followUpTarget = optionalEnum(raw, "followUpTarget", FOLLOW_UP_TARGETS);
  const reviewOutput = optionalEnum(raw, "reviewOutput", REVIEW_OUTPUTS);
  if (reviewOutput === "local" && followUpTarget === "issue") {
    throw new ValidationError(
      'followUpTarget "issue" writes to GitHub; local review keeps follow-ups local (omit followUpTarget or use "comment")',
    );
  }

  const driverForValidation = driver ?? "cursor-agent";
  let stageDrivers: StartJobArgs["stageDrivers"];
  if (raw.stageDrivers !== undefined && raw.stageDrivers !== null) {
    if (!isPlainObject(raw.stageDrivers)) {
      throw new ValidationError("stageDrivers must be an object");
    }
    const sd = raw.stageDrivers as Record<string, unknown>;
    const read = (key: string) => {
      const v = sd[key];
      if (v === undefined || v === null || v === "") return undefined;
      if (typeof v !== "string") {
        throw new ValidationError(`stageDrivers.${key} must be a string or null`);
      }
      const t = v.trim();
      return t || null;
    };
    stageDrivers = {
      build: read("build"),
      review: read("review"),
      rereview: read("rereview"),
      fix: read("fix"),
      challenger: read("challenger"),
    };
  }
  let stageModels: StartJobArgs["stageModels"];
  if (raw.stageModels !== undefined && raw.stageModels !== null) {
    if (!isPlainObject(raw.stageModels)) {
      throw new ValidationError("stageModels must be an object");
    }
    const sm = raw.stageModels;
    stageModels = {
      build: validateStageModel(sm.build, driverForValidation, "build"),
      review: validateStageModel(sm.review, driverForValidation, "review"),
      rereview: validateStageModel(sm.rereview, driverForValidation, "rereview"),
      fix: validateStageModel(sm.fix, driverForValidation, "fix"),
      challenger: validateStageModel(sm.challenger, driverForValidation, "challenger"),
    };
  }

  const legacyModel = modelRaw?.trim() || undefined;
  if (legacyModel === "auto" && !driverSupportsAuto(driverForValidation)) {
    throw new ValidationError(`model "auto" is not supported for driver ${driverForValidation}`);
  }

  const isDocs = jobType === "docs" || profile === "docs";
  const effectiveDryRun = dryRun === true || (dryRun !== false && Boolean(opts.defaultDryRun));
  if (!isDocs && !promptFile?.trim() && !effectiveDryRun) {
    throw new ValidationError("promptFile is required for code and compute jobs");
  }
  let watchdog: StartJobArgs["watchdog"];
  if (raw.watchdog !== undefined && raw.watchdog !== null) {
    watchdog = validateWatchdogPatch(raw.watchdog);
  }
  if (isDocs && !promptFile?.trim() && !docsTemplate) {
    throw new ValidationError("docs jobs need docsTemplate or promptFile");
  }

  const args: StartJobArgs = {
    repoPath,
    remote,
    branch,
    promptFile,
    reviewPromptFile,
    fixPromptFile,
    maxRounds,
    model: legacyModel,
    stageModels,
    stageDrivers,
    driver,
    dryRun,
    ticketUrl,
    linearIssue,
    title,
  };
  if (jobType) args.jobType = jobType;
  if (profile) args.profile = profile;
  if (docsTemplate) args.docsTemplate = docsTemplate;
  if (ticketUrls) args.ticketUrls = ticketUrls;
  if (watchdog) args.watchdog = watchdog;
  if (notify !== undefined) args.notify = notify;
  if (checkpointPolicy && Object.keys(checkpointPolicy).length) {
    args.checkpointPolicy = checkpointPolicy;
  }
  if (tokenBudget !== undefined) args.tokenBudget = tokenBudget;
  if (scopedReview !== undefined) args.scopedReview = scopedReview;
  if (followUpTarget) args.followUpTarget = followUpTarget;
  if (reviewOutput) args.reviewOutput = reviewOutput;
  if (expectPr === false) args.expectPr = false;
  else if (expectPr === true) args.expectPr = true;
  if (base) args.base = base;
  if (interrogateReview === true) args.interrogateReview = true;
  else if (interrogateReview === false) args.interrogateReview = false;
  if (arenaImplement === true) args.arenaImplement = true;
  else if (arenaImplement === false) args.arenaImplement = false;
  const arenaCandidates =
    arenaCandidatesRaw === undefined || arenaCandidatesRaw === null
      ? undefined
      : validateArenaCandidates(arenaCandidatesRaw);
  if (arenaCandidates !== undefined) args.arenaCandidates = arenaCandidates;
  const arenaOn = arenaImplement === true;
  const modelCount = arenaCandidates ?? BUILTIN_ARENA_CANDIDATES;
  const arenaCandidateModels = validateArenaCandidateModels(raw.arenaCandidateModels, modelCount);
  if (arenaCandidateModels) args.arenaCandidateModels = arenaCandidateModels;
  if (arenaCandidateModels && arenaImplement !== true) {
    throw new ValidationError("arenaCandidateModels requires arenaImplement");
  }
  if (arenaCandidates !== undefined && arenaImplement !== true && arenaImplement !== undefined) {
    throw new ValidationError("arenaCandidates requires arenaImplement");
  }
  if (arenaOn && arenaCandidateModels) {
    for (let i = 0; i < arenaCandidateModels.length; i += 1) {
      validateStageModel(
        arenaCandidateModels[i],
        driverForValidation,
        `arenaCandidateModels[${i}]`,
      );
    }
  }
  return args;
}

export function validateMaxActiveJobs(n: unknown, fallback: number): number {
  if (n === undefined || n === null) return fallback;
  return validateBoundedInt(n, "maxActiveJobs", MAX_ACTIVE_JOBS_MIN, MAX_ACTIVE_JOBS_MAX);
}

export function validateDefaultMaxRounds(n: unknown): number {
  if (n === undefined || n === null) return BUILTIN_DEFAULT_MAX_ROUNDS;
  return validateMaxRounds(n) ?? BUILTIN_DEFAULT_MAX_ROUNDS;
}

/** Strict counterpart of parseWatchdogPolicy for user patches (no silent clamping). */
export function validateWatchdogPatch(raw: unknown): Partial<WatchdogPolicy> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new ValidationError("watchdog must be an object");
  const out: Partial<WatchdogPolicy> = {};
  if (raw.inactivityMs !== undefined) {
    out.inactivityMs = validateBoundedInt(
      raw.inactivityMs,
      "watchdog.inactivityMs",
      WATCHDOG_INACTIVITY_MS_MIN,
      WATCHDOG_INACTIVITY_MS_MAX,
    );
  }
  if (raw.stageCapMs !== undefined) {
    out.stageCapMs = validateBoundedInt(
      raw.stageCapMs,
      "watchdog.stageCapMs",
      WATCHDOG_STAGE_CAP_MS_MIN,
      WATCHDOG_STAGE_CAP_MS_MAX,
    );
  }
  if (raw.recoveryAttempts !== undefined) {
    out.recoveryAttempts = validateBoundedInt(
      raw.recoveryAttempts,
      "watchdog.recoveryAttempts",
      WATCHDOG_RECOVERY_ATTEMPTS_MIN,
      WATCHDOG_RECOVERY_ATTEMPTS_MAX,
    );
  }
  return out;
}

function validateStageModelsPatch(raw: unknown): Partial<StageModelDefaults> {
  if (!isPlainObject(raw)) throw new ValidationError("stageModels must be an object");
  const out: Partial<StageModelDefaults> = {};
  for (const key of STAGE_MODEL_KEYS) {
    const v = raw[key];
    if (v === undefined) continue;
    if (v !== null && typeof v !== "string") {
      throw new ValidationError(`stageModels.${key} must be a string or null`);
    }
    out[key] = v;
  }
  return out;
}

function validateNotifyEventsPatch(raw: unknown): Partial<NotifyEventSettings> {
  if (!isPlainObject(raw)) throw new ValidationError("notifyEvents must be an object");
  const out: Partial<NotifyEventSettings> = {};
  for (const key of NOTIFY_EVENT_KEYS) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== "boolean") throw new ValidationError(`notifyEvents.${key} must be a boolean`);
    out[key] = v;
  }
  return out;
}

function nullableTrimmed(v: unknown): string | null {
  return v === null || v === "" ? null : String(v).trim();
}

/**
 * Validates nested jobTypes knobs (e.g. compute watchdog) with the same rules as top-level watchdog.
 * `jobTypes.prePushCi` is a plain object (skip/checks/commands/byRepoSlug) — parsed at gate time (#255).
 */
export function validateJobTypesPatch(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) throw new ValidationError("jobTypes must be an object");
  const compute = raw.compute;
  if (compute !== undefined && compute !== null) {
    if (!isPlainObject(compute)) throw new ValidationError("jobTypes.compute must be an object");
    const wd = (compute as Record<string, unknown>).watchdog;
    if (wd !== undefined && wd !== null) {
      validateWatchdogPatch(wd);
    }
  }
  return raw as Record<string, unknown>;
}

const GITHUB_ACCOUNT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9._-]+)?$/;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/** `githubAccounts`: `{ "owner" | "owner/repo": "<gh login>" }` (#274). */
export function validateGithubAccounts(raw: unknown): Record<string, string> {
  if (raw === null) return {};
  if (!isPlainObject(raw)) throw new ValidationError("githubAccounts must be an object");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!GITHUB_ACCOUNT_KEY_RE.test(key)) {
      throw new ValidationError(`githubAccounts key "${k}" must be "owner" or "owner/repo"`);
    }
    if (typeof v !== "string" || !GITHUB_LOGIN_RE.test(v.trim())) {
      throw new ValidationError(`githubAccounts["${key}"] must be a GitHub username`);
    }
    out[key] = v.trim();
  }
  return out;
}

/** Builds a SettingsPatch from a PATCH /api/settings body; throws ValidationError on bad input. */
export function parseSettingsPatch(payload: Record<string, unknown>): SettingsPatch {
  const patch: SettingsPatch = {};
  if (payload.configured !== undefined) patch.configured = Boolean(payload.configured);
  if (payload.defaultModel !== undefined)
    patch.defaultModel = nullableTrimmed(payload.defaultModel);
  if (payload.defaultDriver !== undefined) {
    patch.defaultDriver = String(payload.defaultDriver ?? "").trim() || "cursor-agent";
  }
  if (payload.hostBindHint !== undefined)
    patch.hostBindHint = nullableTrimmed(payload.hostBindHint);
  if (payload.defaultMaxRounds !== undefined) {
    patch.defaultMaxRounds = validateBoundedInt(
      payload.defaultMaxRounds,
      "maxRounds",
      MAX_ROUNDS_MIN,
      MAX_ROUNDS_MAX,
    );
  }
  if (payload.maxActiveJobs !== undefined) {
    patch.maxActiveJobs = validateBoundedInt(
      payload.maxActiveJobs,
      "maxActiveJobs",
      MAX_ACTIVE_JOBS_MIN,
      MAX_ACTIVE_JOBS_MAX,
    );
  }
  if (payload.autoContinueOnBoot !== undefined) {
    if (typeof payload.autoContinueOnBoot !== "boolean") {
      throw new ValidationError("autoContinueOnBoot must be a boolean");
    }
    patch.autoContinueOnBoot = payload.autoContinueOnBoot;
  }
  if (payload.defaultBaseBranch !== undefined) {
    patch.defaultBaseBranch = nullableTrimmed(payload.defaultBaseBranch);
  }
  if (payload.expectedRevision !== undefined) {
    const rev = payload.expectedRevision;
    if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 0) {
      throw new ValidationError("expectedRevision must be a non-negative integer");
    }
    patch.expectedRevision = rev;
  }
  if (payload.stageModels !== undefined && payload.stageModels !== null) {
    patch.stageModels = validateStageModelsPatch(payload.stageModels);
  }
  if (payload.watchdog !== undefined && payload.watchdog !== null) {
    patch.watchdog = validateWatchdogPatch(payload.watchdog);
  }
  if (payload.notifyEvents !== undefined && payload.notifyEvents !== null) {
    patch.notifyEvents = validateNotifyEventsPatch(payload.notifyEvents);
  }
  if (payload.notify) {
    if (!isPlainObject(payload.notify)) throw new ValidationError("notify must be an object");
    patch.notify = {};
    if (payload.notify.enabled !== undefined) {
      patch.notify.enabled = Boolean(payload.notify.enabled);
    }
    if (payload.notify.recipient !== undefined) {
      patch.notify.recipient = nullableTrimmed(payload.notify.recipient);
    }
  }
  if (Array.isArray(payload.drivers)) {
    patch.drivers = payload.drivers.map((d: unknown) => {
      if (!isPlainObject(d)) throw new ValidationError("drivers entries must be objects");
      const apiKey = d.apiKey;
      return {
        id: String(d.id ?? ""),
        kind: d.kind as DriverEntry["kind"],
        binary: (d.binary as string | null | undefined) ?? null,
        endpoint: (d.endpoint as string | null | undefined) ?? null,
        notes: (d.notes as string | null | undefined) ?? null,
        apiKey:
          typeof apiKey === "string" && apiKey.trim() && !/^•+$/.test(apiKey.trim())
            ? apiKey.trim()
            : apiKey === null
              ? null
              : undefined,
      };
    });
  }
  if (payload.jobTypes !== undefined) {
    patch.jobTypes = validateJobTypesPatch(payload.jobTypes);
  }
  if (payload.presets !== undefined && typeof payload.presets === "object") {
    patch.presets = payload.presets as Record<string, unknown>;
  }
  if (payload.interrogateReview !== undefined) {
    if (typeof payload.interrogateReview !== "boolean") {
      throw new ValidationError("interrogateReview must be a boolean");
    }
    patch.interrogateReview = payload.interrogateReview;
  }
  if (payload.arenaImplement !== undefined) {
    if (typeof payload.arenaImplement !== "boolean") {
      throw new ValidationError("arenaImplement must be a boolean");
    }
    patch.arenaImplement = payload.arenaImplement;
  }
  if (payload.arenaCandidates !== undefined) {
    patch.arenaCandidates = validateArenaCandidates(payload.arenaCandidates);
  }
  if (payload.githubAccounts !== undefined) {
    patch.githubAccounts = validateGithubAccounts(payload.githubAccounts);
  }
  if (payload.checkpointPolicy !== undefined && payload.checkpointPolicy !== null) {
    patch.checkpointPolicy = validateCheckpointPolicy(payload.checkpointPolicy);
  }
  if (payload.webhook !== undefined && payload.webhook !== null) {
    patch.webhook = validateWebhookPatch(payload.webhook);
  }
  if (payload.tokenBudget !== undefined) {
    patch.tokenBudget = validateTokenBudget(payload.tokenBudget) ?? null;
  }
  if (payload.reviewOutput !== undefined && payload.reviewOutput !== null) {
    const v = optionalEnum(payload, "reviewOutput", REVIEW_OUTPUTS);
    if (v) patch.reviewOutput = v;
  }
  if (payload.scopedReview !== undefined && payload.scopedReview !== null) {
    patch.scopedReview = validateScopedReviewPatch(payload.scopedReview);
  }
  if (payload.stageDrivers !== undefined && payload.stageDrivers !== null) {
    if (!isPlainObject(payload.stageDrivers)) {
      throw new ValidationError("stageDrivers must be an object");
    }
    const sd = payload.stageDrivers as Record<string, unknown>;
    const read = (key: keyof StageDriverDefaults) => {
      if (sd[key] === undefined) return undefined;
      const v = sd[key];
      if (v === null || v === "") return null;
      if (typeof v !== "string") {
        throw new ValidationError(`stageDrivers.${key} must be a string or null`);
      }
      return v.trim() || null;
    };
    patch.stageDrivers = {
      build: read("build"),
      review: read("review"),
      rereview: read("rereview"),
      fix: read("fix"),
      challenger: read("challenger"),
    };
  }
  if (payload.openAiCompatible !== undefined && payload.openAiCompatible !== null) {
    if (!isPlainObject(payload.openAiCompatible)) {
      throw new ValidationError("openAiCompatible must be an object");
    }
    const o = payload.openAiCompatible as Record<string, unknown>;
    patch.openAiCompatible = {};
    if (o.onError !== undefined) {
      if (o.onError !== "fallback" && o.onError !== "fail") {
        throw new ValidationError('openAiCompatible.onError must be "fallback" or "fail"');
      }
      patch.openAiCompatible.onError = o.onError;
    }
    if (o.maxConcurrent !== undefined) {
      patch.openAiCompatible.maxConcurrent = validateBoundedInt(
        o.maxConcurrent,
        "openAiCompatible.maxConcurrent",
        1,
        32,
      );
    }
    if (o.contextLimit !== undefined) {
      patch.openAiCompatible.contextLimit = validateBoundedInt(
        o.contextLimit,
        "openAiCompatible.contextLimit",
        1024,
        1_000_000,
      );
    }
  }
  return patch;
}

export { parseWatchdogPolicy };
