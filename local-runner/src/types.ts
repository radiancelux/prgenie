export type JobStage =
  | "building"
  | "reviewing"
  | "fixing"
  | "approved"
  | "changes_remaining"
  | "stuck"
  | "failed"
  | "stopped"
  | "interrupted"
  /** Paused at a safe point because the job's token budget ran out (#280); continue_job resumes. */
  | "budget_exceeded";

export type JobWorkerState = {
  pid: number;
  hostname: string;
  startedAt: string;
  /** Random per-claim id; release only clears a claim whose token matches. */
  token?: string;
  /** OS process start time (`/proc/<pid>/stat` field 22, or `ps lstart`); guards PID reuse. */
  procStartTime?: string | null;
};

export type JobProfile = "code" | "docs" | "compute";

/** Job notify events (#277): one per attention/terminal stage transition. */
export type JobNotifyEvent =
  | "approved"
  | "changes_remaining"
  | "budget_exceeded"
  | "failed"
  | "stuck"
  | "stopped"
  | "interrupted";

/** Where review output goes: `pr` comments (default) or `local` runner state only. */
export type ReviewOutput = "pr" | "local";

/** Where scoped review files out-of-scope findings (#280). */
export type FollowUpTarget = "issue" | "comment";

/** Tokens spent in one review round (#280): its review pass(es) and the fix that followed. */
export type RoundTokens = {
  review: TokenUsage | null;
  fix: TokenUsage | null;
  total: TokenUsage;
};

/** Tokens by stage kind across the whole job (#280). */
export type JobStageTokens = {
  build: TokenUsage;
  review: TokenUsage;
  fix: TokenUsage;
};

/** Where a job paused for its token budget and what continue_job resumes (#280). */
export type JobBudgetPause = {
  at: string;
  budget: number;
  used: number;
  /** Stage the job resumes at on continue_job. */
  resumeStage: "reviewing" | "fixing";
  /** Which stage just finished when the budget check tripped. */
  after: "building" | "reviewing" | "fixing";
};

/** An out-of-scope finding scoped review filed instead of blocking (#280). */
export type JobFollowUp = {
  round: number;
  title: string;
  detail?: string;
  /** `local`: local review mode kept it in runner state only. */
  filedAs: FollowUpTarget | "local";
  /** GitHub issue URL when filedAs is issue and creation worked. */
  url?: string | null;
  error?: string;
};

/**
 * Per-job (or runner-default) webhook target (#277). `secret` signs each POST (HMAC-SHA256);
 * `headers` are sent as-is (e.g. a receiver's sender key). Both are masked in API views.
 */
export type JobNotifyConfig = {
  url: string;
  secret?: string;
  headers?: Record<string, string>;
  /** Events to send; omitted means every {@link JobNotifyEvent}. */
  events?: JobNotifyEvent[];
};

export type JobStageModelKey = "build" | "review" | "rereview" | "fix" | "challenger";

export type JobStageModels = {
  build: string;
  review: string;
  rereview: string;
  fix: string;
  challenger?: string;
};

export type JobStageModelsInput = Partial<JobStageModels>;

export type JobStageDrivers = {
  build?: string | null;
  review?: string | null;
  rereview?: string | null;
  fix?: string | null;
  challenger?: string | null;
};

/** One review round, recorded after its verdict (#277). */
export type JobRoundSummary = {
  round: number;
  verdict: "APPROVE" | "CHANGES";
  at: string;
  /** Short reviewer findings (bullets from the reviewer's final message), redacted and capped. */
  findings: string[];
  /** Files changed since the previous round's head (round 1: since the base). Capped. */
  filesChanged: string[];
  filesChangedTruncated?: boolean;
  headSha: string | null;
  /** Tokens spent in this round (#280); fix tokens are added when the fix stage finishes. */
  tokens?: RoundTokens;
  /** Scoped review (#280): out-of-scope findings split off this round instead of blocking. */
  followUps?: string[];
  /** Scoped review turned a CHANGES with only out-of-scope findings into APPROVE (#280). */
  scopedApprove?: boolean;
  /** Local review mode: the reviewer's full feedback (redacted, capped); never posted to the PR. */
  feedback?: string;
  /** Local review mode: the fixer's summary from their final message (redacted, capped). */
  fixSummary?: string;
  /** Local review mode: new PR comments/reviews appeared during review or fix of this round. */
  postedToPr?: boolean;
};

/** What happens at the round cap (#277): `wait` for a PM/owner, or `auto` continue. */
export type CheckpointMode = "wait" | "auto";

export type CheckpointPolicy = {
  mode: CheckpointMode;
  /** `auto`: continue after this long with no continue_job (ms). */
  autoContinueAfterMs: number;
  /** `auto`: rounds added per auto-continue. */
  autoExtraRounds: number;
  /** Hard ceiling on maxRounds; auto never goes past it (and continue_job cannot pass 10). */
  maxTotalRounds: number;
  /** A waiting checkpoint re-notifies after this long (ms). */
  reminderIntervalMs: number;
  /** Reminders per checkpoint (0 = none). */
  maxReminders: number;
};

export interface JobInput {
  repoPath: string;
  branch: string;
  promptFile: string;
  reviewPromptFile?: string;
  fixPromptFile?: string;
  maxRounds?: number;
  /** Legacy single-model override (all stages). */
  model?: string;
  /** Per-stage model overrides at job creation. */
  stageModels?: JobStageModelsInput;
  /** Per-stage driver overrides at job creation (#299). */
  stageDrivers?: JobStageDrivers;
  /** Agent driver id (cursor-agent, claude-code, local-model, …). */
  driver?: string;
  /** Clone URL instead of local repoPath when set. */
  remote?: string;
  ticketUrl?: string;
  /** Extra tickets the job covers (http(s) links). */
  ticketUrls?: string[];
  linearIssue?: string;
  /** `docs` worktrees a business/policy repo; default is code. */
  jobType?: JobProfile;
  /** Alias for jobType (MCP / dashboard). */
  profile?: JobProfile;
  /** Built-in docs template when jobType is docs. */
  docsTemplate?: "marketing" | "policy" | "research";
  /** Per-job watchdog override. Snapshotted at creation; a running job can raise it via extend_job_watchdog. */
  watchdog?: {
    inactivityMs?: number;
    stageCapMs?: number;
    recoveryAttempts?: number;
  };
  /** Human label for dashboard rows (derived at create when omitted). */
  title?: string;
  /**
   * When false, a successful build with no GitHub PR finishes as approved (issues-only / audit jobs).
   * Default true: missing PR after build becomes stuck.
   */
  expectPr?: boolean;
  /** Opt-in adversarial second reviewer (#249); default from runner settings when omitted. */
  interrogateReview?: boolean;
  /** Opt-in parallel implement candidates (#250); default from runner settings when omitted. */
  arenaImplement?: boolean;
  /** Number of parallel arena candidates when arena is on (#250). */
  arenaCandidates?: number;
  /** Per-candidate model overrides for arena fan-out (#250). */
  arenaCandidateModels?: string[];
  /**
   * Webhook for attention/terminal transitions (#277). Overrides the runner default
   * (`settings.webhook`); `false` turns the webhook off for this job. Kept across continue_job.
   */
  notify?: JobNotifyConfig | false;
  /** Per-job checkpoint override (#277); merged over the runner's `checkpointPolicy`. */
  checkpointPolicy?: Partial<CheckpointPolicy>;
  /**
   * Base branch for a job with no PR yet (e.g. `develop`), used for the new branch, diffs and
   * merges (#279). Once a PR exists its GitHub `baseRefName` wins.
   */
  base?: string;
  /**
   * Token budget for the whole job (#280; total tokens incl. cache, as on the dashboard). Overrides
   * the runner's `tokenBudget`; 0 or null turns the budget off for this job.
   */
  tokenBudget?: number | null;
  /** Scoped review mode (#280); default from runner settings when omitted. */
  scopedReview?: boolean;
  /** Where scoped review files out-of-scope findings (#280); default from runner settings. */
  followUpTarget?: FollowUpTarget;
  /** `local`: review never writes to GitHub (feedback stays in runner state). Default from settings. */
  reviewOutput?: ReviewOutput;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export type CiRollupStatus =
  | "pending"
  | "success"
  | "failure"
  | "neutral"
  | "unknown"
  | "merged"
  | "merge_conflict"
  | "closed";

export interface DocLintFinding {
  file: string;
  line: number;
  column?: number;
  rule: string;
  message: string;
}

export interface CiStatusInfo {
  status: CiRollupStatus;
  summary?: string;
  checkedAt: string;
  checksUrl?: string;
  /** Set when GitHub reports the PR merged (ISO 8601). */
  mergedAt?: string | null;
  /** First-line gh/origin stderr when lookup fails (no secrets). */
  reason?: string;
  /** Origin `origin pr checks` when reachable; otherwise GitHub Actions rollup via `gh`. */
  source: "origin" | "github" | "doc-checks";
  /** PR head commit this status describes (#290); a new pushed head makes it stale. */
  headSha?: string | null;
  /** Structured markdownlint findings (docs jobs / doc-checks source). */
  findings?: DocLintFinding[];
  /** True when more than {@link DOC_LINT_FINDINGS_CAP} findings were emitted by the linter. */
  findingsTruncated?: boolean;
}

/** Generous cap for persisted doc lint findings (see local-runner README). */
export const DOC_LINT_FINDINGS_CAP = 250;

export type WatchdogState = {
  lastActivityAt: string | null;
  stageStartedAt: string | null;
  recoveryAttemptsUsed: number;
  lastRecoveryAt: string | null;
  lastStallReason: string | null;
  /** Last test-loop thrash diagnostic (#306), if the runner intervened during build/fix. */
  lastTestLoopDiagnostic?: string | null;
  testLoopSteerAt?: string | null;
};

/** Live dashboard hints while a stage runs (cleared between stages). */
export type JobRuntimeState = {
  waitMode: "agent" | "command";
  command?: {
    summary: string;
    detail?: string;
    startedAt: string;
    processLabel?: string;
  };
};

/** Runner-owned wait hint (GitHub rate limit, post-build push, etc.). */
export type JobStatusDetail = {
  reason: string;
  /** ISO-8601 time when the wait is expected to end (best effort). */
  until?: string;
  phase?: string;
};

export type JobQueueState = {
  queued: boolean;
  position?: number;
  since?: string;
};

export type JobContinueHistoryEntry = {
  at: string;
  extraRounds: number;
  priorMaxRounds: number;
  newMaxRounds: number;
  prompt: string | null;
  model: string | null;
  /** Set when an interrupted pre-PR job re-ran its build stage instead of a fix round. */
  resumedStage?: "building" | "post_build_pr";
  /** Set when this continue resumed a `budget_exceeded` pause (#280). */
  resumedFromBudget?: "reviewing" | "fixing";
  /** Set when this continue changed the token budget (#280). */
  priorTokenBudget?: number | null;
  newTokenBudget?: number | null;
};

export type JobEffectiveSnapshot = {
  maxRounds: number;
  stageModels: JobStageModels;
  stageDrivers?: JobStageDrivers;
  baseRef: string | null;
  watchdogInactivityMs: number;
  watchdogStageCapMs: number;
  watchdogRecoveryAttempts: number;
  /** Snapshotted at job creation when interrogate review is enabled (#249). */
  interrogateReview?: boolean;
  /** Snapshotted at job creation when arena implement is enabled (#250). */
  arenaImplement?: boolean;
  arenaCandidates?: number;
  arenaCandidateModels?: string[];
  /** Snapshotted at job creation (#280). */
  scopedReview?: boolean;
  followUpTarget?: FollowUpTarget;
  reviewOutput?: ReviewOutput;
};

export interface JobRecord {
  id: string;
  createdAt: string;
  updatedAt: string;
  input: JobInput;
  stage: JobStage;
  reviewRound: number;
  maxRounds: number;
  /** Legacy display field; build model at creation. */
  model: string;
  /** Resolved per-stage models snapshot at job creation. */
  stageModels?: JobStageModels;
  /** Resolved per-stage driver ids at job creation (#299). */
  stageDrivers?: JobStageDrivers;
  /** OpenAI-compatible stages that fell back to the job cloud driver. */
  openAiCompatibleFallbacks?: Array<{
    stage: string;
    endpoint: string;
    errorKind: string;
    at: string;
  }>;
  /**
   * Driver-reported or observed model id per stage (when known).
   * Review round 1 is `review`; review round 2+ is `rereview`.
   */
  stageModelActual?: Partial<JobStageModels>;
  effectiveSnapshot?: JobEffectiveSnapshot;
  watchdog?: WatchdogState;
  runtime?: JobRuntimeState | null;
  /** Visible wait state for dashboard/API while the worker is blocked on GitHub or post-build I/O. */
  statusDetail?: JobStatusDetail | null;
  queueState?: JobQueueState;
  driverId: string;
  worktreePath: string | null;
  /**
   * Best-effort base ref (e.g. origin/main). For a reused worktree this is the first
   * resolvable probe ref, which may differ from the ref the branch was created from.
   */
  baseRef?: string | null;
  /** Best-effort tip SHA of {@link JobRecord.baseRef}; empty string when it could not be resolved. */
  baseSha?: string | null;
  /**
   * PR base branch (`baseRefName`, e.g. `develop`) last synced from GitHub or `input.base` (#279).
   * Re-read each review/fix round so a retargeted PR is picked up.
   */
  prBaseRefName?: string | null;
  repoSlug: string;
  prUrl: string | null;
  prNumber: number | null;
  /** Cached from GitHub isDraft; dashboard Draft/Ready pill. */
  prIsDraft: boolean | null;
  /** HEAD SHA when runner recorded VERDICT: APPROVE. */
  approveHeadSha: string | null;
  /** ISO timestamp once GitHub reports the PR as no longer draft after `gh pr ready` (idempotent). */
  readyPromotedAt: string | null;
  /** Failed draft→ready attempts; promotion stops after MAX_READY_PROMOTE_ATTEMPTS (#286). */
  readyPromoteAttempts?: number;
  /** Last head SHA the runner saw pushed for this job, and when (#290). */
  pushedHeadSha?: string | null;
  pushedAt?: string | null;
  linearIssue: string | null;
  /** Primary ticket; `ticketUrls` lists every ticket (primary first) when the job covers several. */
  ticketUrl: string | null;
  ticketUrls?: string[];
  /** Base title for agent row (without Linear issue prefix). */
  title: string;
  tokenUsage: TokenUsage | null;
  /** Local / $0 tokens (#299); excluded from {@link JobRecord.tokenBudget} accounting. */
  tokenUsageLocal?: TokenUsage | null;
  ciStatus: CiStatusInfo | null;
  lastVerdict: "APPROVE" | "CHANGES" | null;
  /** Local review mode: the job's gh account posted a comment or review during an agent stage. */
  postedToPr?: boolean;
  error: string | null;
  logPath: string;
  steerQueue: string[];
  stopRequested: boolean;
  /**
   * Detached `job-worker` process executing this job (survives HTTP server restart). Owned by
   * claim/release in `job-worker-lock.ts`; `saveJob` keeps the on-disk value unless set to `null`.
   */
  worker?: JobWorkerState | null;
  dryRun: boolean;
  /** Dry-run preflight gaps (#158); real jobs block before create. */
  preflightWarnings?: string[];
  /** Set while the job lives under `archived/` (dashboard Remove / MCP archive_job); null when live. */
  archivedAt: string | null;
  /** Extra fix→review rounds started via continue_job / POST continue. */
  continueHistory?: JobContinueHistoryEntry[];
  /**
   * Set when `serve` auto-continued this job after a reboot. A matching `bootId` blocks another
   * auto-continue until the machine boots again.
   */
  rebootAutoContinue?: { bootId: string; at: string } | null;
  /**
   * Build stage finished but the runner has not linked a PR yet (PR step failed or was rate-limited).
   * continue_job resumes at the PR step instead of re-running the implementor.
   */
  postBuildPendingPr?: boolean;
  /**
   * Bumped by `saveJob` each time the persisted stage changes (#277). Notify events key on it so
   * each transition is sent exactly once, even when the runner restarts in between.
   */
  stageSeq?: number;
  /** Per review round: verdict, findings and files touched (#277 checkpoint / loop detection). */
  roundHistory?: JobRoundSummary[];
  /** ISO time of the last persisted stage change (#277). */
  stageChangedAt?: string;
  /** Resolved token budget (#280); null/0 = none. continue_job can raise it. */
  tokenBudget?: number | null;
  /** Tokens by stage kind (#280). */
  tokensByStage?: JobStageTokens;
  /** Per-round tokens by stage (#280), keyed by review round. */
  roundTokens?: Record<string, { review?: TokenUsage; fix?: TokenUsage }>;
  /** Log usage already attributed to a stage (#280); the next stage gets the rest. */
  tokensAccounted?: TokenUsage;
  /** Set while the job is paused at `budget_exceeded` (#280). */
  budgetPause?: JobBudgetPause | null;
  /** Out-of-scope findings filed by scoped review (#280). */
  followUps?: JobFollowUp[];
}

export interface ContinueJobArgs {
  id: string;
  prompt?: string;
  promptFile?: string;
  extraRounds?: number;
  model?: string;
  /** New absolute token budget for the job (#280); 0 removes it. */
  tokenBudget?: number;
}

export interface StartJobArgs {
  repoPath?: string;
  remote?: string;
  branch: string;
  promptFile?: string;
  reviewPromptFile?: string;
  fixPromptFile?: string;
  maxRounds?: number;
  model?: string;
  stageModels?: JobStageModelsInput;
  stageDrivers?: JobStageDrivers;
  driver?: string;
  dryRun?: boolean;
  ticketUrl?: string;
  ticketUrls?: string[];
  linearIssue?: string;
  jobType?: JobProfile;
  profile?: JobProfile;
  docsTemplate?: JobInput["docsTemplate"];
  watchdog?: JobInput["watchdog"];
  /** Human label for dashboard rows (derived at create when omitted). */
  title?: string;
  /** See {@link JobInput.expectPr}. */
  expectPr?: boolean;
  /** Enable adversarial challenger pass after the primary reviewer (#249). */
  interrogateReview?: boolean;
  /** Run N parallel implement candidates, then synthesize one branch (#250). */
  arenaImplement?: boolean;
  arenaCandidates?: number;
  arenaCandidateModels?: string[];
  /** See {@link JobInput.notify} (#277). */
  notify?: JobNotifyConfig | false;
  /** See {@link JobInput.checkpointPolicy} (#277). */
  checkpointPolicy?: Partial<CheckpointPolicy>;
  /** See {@link JobInput.tokenBudget} (#280). */
  tokenBudget?: number | null;
  /** See {@link JobInput.scopedReview} (#280). */
  scopedReview?: boolean;
  /** See {@link JobInput.followUpTarget} (#280). */
  followUpTarget?: FollowUpTarget;
  /** See {@link JobInput.base} (#279). */
  base?: string;
  /** See {@link JobInput.reviewOutput}. */
  reviewOutput?: ReviewOutput;
}

export type JobEvent =
  | { type: "stage"; stage: JobStage; reviewRound: number }
  | { type: "log"; line: string }
  | { type: "pr"; url: string }
  | { type: "done"; stage: JobStage };
