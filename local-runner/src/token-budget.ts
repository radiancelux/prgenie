/**
 * Token budget and per-stage / per-round token accounting (#280).
 *
 * The runner already sums agent usage from the job log (`job.tokenUsage`). This module attributes
 * that running total to stages and review rounds, and decides when a job has spent its budget.
 * Like the round cap, the budget is a checkpoint, not a stop: the job pauses at the end of a
 * stage (`budget_exceeded`), a notify event goes out, and one continue_job call with a raised
 * `tokenBudget` resumes exactly where it paused.
 */
import type {
  JobBudgetPause,
  JobRecord,
  JobRoundSummary,
  JobStageTokens,
  RoundTokens,
  TokenUsage,
} from "./types.js";

/** Largest accepted budget (1e10 tokens): a typo guard, not a real limit. */
export const TOKEN_BUDGET_MAX = 10_000_000_000;
/** Smallest non-zero budget; anything lower would pause before the first review. */
export const TOKEN_BUDGET_MIN = 1_000;

export function zeroUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

export function addUsage(
  a: TokenUsage | null | undefined,
  b: TokenUsage | null | undefined,
): TokenUsage {
  const x = a ?? zeroUsage();
  const y = b ?? zeroUsage();
  const input = x.input + y.input;
  const output = x.output + y.output;
  const cacheRead = x.cacheRead + y.cacheRead;
  const cacheWrite = x.cacheWrite + y.cacheWrite;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

/** `after - before`, per field, never negative. */
export function usageDelta(
  before: TokenUsage | null | undefined,
  after: TokenUsage | null | undefined,
): TokenUsage {
  const b = before ?? zeroUsage();
  const a = after ?? zeroUsage();
  const input = Math.max(0, a.input - b.input);
  const output = Math.max(0, a.output - b.output);
  const cacheRead = Math.max(0, a.cacheRead - b.cacheRead);
  const cacheWrite = Math.max(0, a.cacheWrite - b.cacheWrite);
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

function maxUsage(a: TokenUsage | null | undefined, b: TokenUsage | null | undefined): TokenUsage {
  const x = a ?? zeroUsage();
  const y = b ?? zeroUsage();
  const input = Math.max(x.input, y.input);
  const output = Math.max(x.output, y.output);
  const cacheRead = Math.max(x.cacheRead, y.cacheRead);
  const cacheWrite = Math.max(x.cacheWrite, y.cacheWrite);
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

export type AccountStage = "building" | "reviewing" | "fixing";

const STAGE_KEY: Record<AccountStage, keyof JobStageTokens> = {
  building: "build",
  reviewing: "review",
  fixing: "fix",
};

/**
 * Attribute log usage not yet accounted to `stage` (and, for review/fix, to the current review
 * round). Synchronous on job state, so overlapping calls (parallel arena candidates) never count
 * the same tokens twice. Returns the tokens attributed by this call.
 */
export function accountStageTokens(
  job: JobRecord,
  stage: AccountStage,
  current: TokenUsage | null,
): TokenUsage {
  if (!current) return zeroUsage();
  const delta = usageDelta(job.tokensAccounted, current);
  job.tokensAccounted = maxUsage(job.tokensAccounted, current);
  if (!delta.total) return delta;
  const byStage = job.tokensByStage ?? {
    build: zeroUsage(),
    review: zeroUsage(),
    fix: zeroUsage(),
  };
  const key = STAGE_KEY[stage];
  byStage[key] = addUsage(byStage[key], delta);
  job.tokensByStage = byStage;
  if (stage !== "building" && job.reviewRound > 0) {
    const rounds = job.roundTokens ?? {};
    const k = String(job.reviewRound);
    const slot = rounds[k] ?? {};
    const sk = stage === "reviewing" ? "review" : "fix";
    slot[sk] = addUsage(slot[sk], delta);
    rounds[k] = slot;
    job.roundTokens = rounds;
    syncRoundTokens(job);
  }
  return delta;
}

export function roundTokensFor(job: JobRecord, round: number): RoundTokens | undefined {
  const slot = job.roundTokens?.[String(round)];
  if (!slot) return undefined;
  const review = slot.review ?? null;
  const fix = slot.fix ?? null;
  return { review, fix, total: addUsage(review, fix) };
}

/** Copy per-round tokens onto the matching `roundHistory` entries. */
export function syncRoundTokens(job: JobRecord): void {
  for (const r of job.roundHistory ?? []) {
    const t = roundTokensFor(job, r.round);
    if (t) r.tokens = t;
  }
}

/** The resolved budget for a job: per-job value wins, else the runner default; 0/null = none. */
export function resolveTokenBudget(
  input: number | null | undefined,
  settingsDefault: number | null | undefined,
): number | null {
  const v = input !== undefined ? input : settingsDefault;
  return typeof v === "number" && v > 0 ? Math.floor(v) : null;
}

export function jobTokensUsed(job: JobRecord): number {
  return job.tokenUsage?.total ?? 0;
}

export function jobLocalTokensUsed(job: JobRecord): number {
  return job.tokenUsageLocal?.total ?? 0;
}

/** True when the job has a budget and its tokens reached it. */
export function budgetExhausted(job: JobRecord): boolean {
  const budget = job.tokenBudget ?? 0;
  return budget > 0 && jobTokensUsed(job) >= budget;
}

/**
 * Suggested raise (#286): enough room for one more unit of work, not a token sliver.
 * `max(budget, used) + headroom`, where headroom is the larger of the last review round's cost
 * (review + fix) and the average cost of the stages that ran, never below
 * {@link TOKEN_BUDGET_MIN} or a quarter of what the job has used. Capped at TOKEN_BUDGET_MAX.
 */
export function suggestRaisedBudget(
  budget: number,
  used: number,
  costs: { lastRound?: number | null; avgStage?: number | null } = {},
): number {
  const headroom = Math.max(
    costs.lastRound ?? 0,
    costs.avgStage ?? 0,
    Math.ceil(used * 0.25),
    TOKEN_BUDGET_MIN,
  );
  return Math.min(TOKEN_BUDGET_MAX, Math.max(budget, used) + Math.ceil(headroom));
}

/** Last round's total and the average stage cost, for {@link suggestRaisedBudget}. */
export function budgetCostsFor(job: JobRecord): {
  lastRound: number | null;
  avgStage: number | null;
} {
  let lastRound: number | null = null;
  const rounds = job.roundTokens ?? {};
  const keys = Object.keys(rounds)
    .map(Number)
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  const last = keys.at(-1);
  if (last !== undefined) {
    const t = roundTokensFor(job, last);
    lastRound = t?.total?.total ?? null;
  }
  const stages = job.tokensByStage
    ? [job.tokensByStage.build, job.tokensByStage.review, job.tokensByStage.fix]
        .map((x) => x?.total ?? 0)
        .filter((n) => n > 0)
    : [];
  const avgStage = stages.length
    ? Math.ceil(stages.reduce((a, b) => a + b, 0) / stages.length)
    : null;
  return { lastRound, avgStage };
}

/** The suggested `tokenBudget` for a paused (or refused) job. */
export function suggestBudgetForJob(
  job: JobRecord,
  budget = job.tokenBudget ?? 0,
  used = jobTokensUsed(job),
): number {
  return suggestRaisedBudget(budget, used, budgetCostsFor(job));
}

export type BudgetContinueCall = {
  tool: "continue_job";
  args: { id: string; tokenBudget: number };
  http: { method: "POST"; path: string; body: { tokenBudget: number } };
};

/** What a PM bot needs to decide on a budget pause (`budget_exceeded` payload). */
export type BudgetInfo = {
  budget: number;
  used: number;
  overBy: number;
  after: JobBudgetPause["after"];
  resumeStage: JobBudgetPause["resumeStage"];
  byStage: JobStageTokens | null;
  rounds: Array<{ round: number; verdict: JobRoundSummary["verdict"]; tokens: RoundTokens | null }>;
  suggestedBudget: number;
  continue: BudgetContinueCall;
};

export function buildBudgetInfo(job: JobRecord): BudgetInfo {
  const pause = job.budgetPause;
  const budget = pause?.budget ?? job.tokenBudget ?? 0;
  const used = pause?.used ?? jobTokensUsed(job);
  const suggestedBudget = suggestBudgetForJob(job, budget, used);
  return {
    budget,
    used,
    overBy: Math.max(0, used - budget),
    after: pause?.after ?? "reviewing",
    resumeStage: pause?.resumeStage ?? "reviewing",
    byStage: job.tokensByStage ?? null,
    rounds: (job.roundHistory ?? []).map((r) => ({
      round: r.round,
      verdict: r.verdict,
      tokens: r.tokens ?? roundTokensFor(job, r.round) ?? null,
    })),
    suggestedBudget,
    continue: {
      tool: "continue_job",
      args: { id: job.id, tokenBudget: suggestedBudget },
      http: {
        method: "POST",
        path: `/api/jobs/${encodeURIComponent(job.id)}/continue`,
        body: { tokenBudget: suggestedBudget },
      },
    },
  };
}

/** Token summary included in every notify payload. */
export type NotifyTokens = {
  used: TokenUsage | null;
  budget: number | null;
  byStage: JobStageTokens | null;
  perRound: Array<{ round: number; total: number }>;
};

export function notifyTokens(job: JobRecord): NotifyTokens {
  return {
    used: job.tokenUsage ?? null,
    budget: job.tokenBudget && job.tokenBudget > 0 ? job.tokenBudget : null,
    byStage: job.tokensByStage ?? null,
    perRound: (job.roundHistory ?? [])
      .map((r) => ({
        round: r.round,
        total: (r.tokens ?? roundTokensFor(job, r.round))?.total.total ?? 0,
      }))
      .filter((r) => r.total > 0),
  };
}

export function fmtTokenCount(n: number): string {
  if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`;
  if (n >= 1_000) return `${Math.round(n / 100) / 10}k`;
  return String(n);
}
