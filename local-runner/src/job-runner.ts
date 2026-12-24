import { appendFile } from "node:fs/promises";
import type { RunnerConfig } from "./config.js";
import { AgentRunner } from "./agent.js";
import { getAgentDriverForEntry } from "./drivers/built-in.js";
import {
  fetchLatestPrCommentId,
  fetchLatestPrReviewId,
  fetchNewPrActivityBy,
  ghCurrentLogin,
  fetchPrVerdictSince,
  findPrForBranch,
  isBranchSyncedWithOrigin,
  postPrComment,
  type Verdict,
} from "./github.js";
import { resolveReviewVerdict, reviewerFinalText } from "./review-verdict.js";
import { JobControl } from "./job-control.js";
import {
  DEFAULT_FIX_PROMPT,
  DEFAULT_IMPLEMENT_PROMPT,
  DEFAULT_REVIEW_PROMPT,
  DRY_RUN_PLACEHOLDER_PROMPT,
  mergeConflictFixSection,
} from "./prompts.js";
import {
  isDocsTemplateId,
  DOCS_REVIEW_PROMPT,
  resolveDocsFixPrompt,
  resolveDocsImplementPrompt,
} from "./docs-prompts.js";
import { isDocsJob } from "./doc-checks.js";
import { formatJobEmailHtml, sendResendEmail, type FetchFn } from "./resend.js";
import {
  findDriverEntry,
  loadNotifySettings,
  loadSettings,
  resolveNotifyRecipient,
} from "./notify-settings.js";
import { loadJob, readLogTail, saveJob } from "./store.js";
import { deliverDueNotifications, enqueueJobTransition } from "./notify-outbox.js";
import { recordReviewRound } from "./round-history.js";
import type { JobBudgetPause, JobEvent, JobRecord, JobStage } from "./types.js";
import { ghRaw } from "./github.js";
import {
  capFeedback,
  ghGuardEnv,
  isLocalReview,
  localFixSection,
  localizeAgentPrompt,
  priorLocalFeedbackSection,
} from "./local-review.js";
import { splitTokenUsageFromLog } from "./usage.js";
import { accountStageTokens, budgetExhausted, jobTokensUsed } from "./token-budget.js";
import { runAgentWithOptionalOpenAiFallback } from "./agent-stage-execute.js";
import { buildOpenAiCompatibleReviewPrompt } from "./openai-compatible-review-prompt.js";
import {
  challengerDriverIdForJob,
  driverIdForActiveStage,
  outputFormatForDriverKind,
  resolveDriverEntryOrDefault,
} from "./job-drivers.js";
import {
  fileFollowUps,
  followUpTargetFor,
  newFollowUps,
  parseScopedFindings,
  resolveScopedVerdict,
  SCOPED_REVIEW_SUPPLEMENT,
  scopedReviewEnabled,
  type ScopedFindings,
} from "./scoped-review.js";
import { restCreateIssue } from "./github-rest.js";
import { repoSlugFromPrUrl } from "./ci.js";
import {
  branchHasNoCommitsBeyondBase,
  cloneRepo,
  ensureWorktree,
  mergeOntoBaseOrConflict,
  verifyMergeResolved,
  type MergeOntoBaseResult,
} from "./worktree.js";
import { branchExistsOnOrigin, worktreePathExists } from "./worktree-cleanup.js";
import { cursorWorktreeDir } from "./paths.js";
import { fetchPrViewInfo, readHeadSha } from "./draft-pr.js";
import { runAgentWithWatchdog, type StageWatchdogOptions } from "./stage-watchdog.js";
import { adoptRaisedWatchdog } from "./watchdog-extend.js";
import { baseBranchName, baseBranchPromptSection, syncJobBase } from "./pr-base.js";
import { isComputeJob } from "./job-type-watchdog.js";
import { createProcessActivitySampler } from "./watchdog-process-activity.js";
import {
  CODE_E2E_TEST_LOOP_GUIDANCE_SECTION,
  promptIncludesE2eTestLoopGuidance,
  TEST_LOOP_THRASH_STEER,
} from "./e2e-test-loop-guidance.js";
import { trackShellToolLine, type ShellToolTracker } from "./stream-json-log.js";
import {
  createTestLoopDetectorState,
  noteCodeProgress,
  onTestLoopShellCompleted,
  type TestLoopDetectorState,
} from "./test-loop-detector.js";
import {
  challengerModelForJob,
  modelForActiveStage,
  recordActualModel,
  stageModelKeyForRun,
  type ResolvedStageModels,
} from "./job-models.js";
import { setJobError } from "./job-error.js";
import { parseWatchdogPolicy } from "./runner-policy.js";
import {
  jobExpectsPr,
  NO_PR_GUARD_MESSAGE,
  resolvePostBuildNoPr,
  resolvePostBuildNoPrError,
  isTransientPrEnsureError,
} from "./job-pr-policy.js";
import { diagnosePrSetupIssues, enrichNoPrGuardMessage } from "./job-preflight.js";
import { ensureDraftPrAfterBuild, pushBranch } from "./post-build-pr.js";
import { markCiPendingForPushedHead } from "./ci-head.js";
import { git as defaultGit, gh as defaultGh } from "./github.js";
import { maybeCleanupJobWorktree } from "./worktree-cleanup.js";
import { readStagePromptFile, type PromptFileBases } from "./prompt-file.js";
import { reviewRoundSupplement } from "./blast-radius-review.js";
import {
  agentStageFinalText,
  hasProveEvidence,
  proveEvidenceGateApplies,
} from "./prove-it-works.js";
import { runPrePushCiGate } from "./pre-push-ci-gate.js";
import {
  buildCombinedInterrogateComment,
  challengerDroppedSelfReport,
  CODE_INTERROGATE_CHALLENGER_SECTION,
  DOCS_INTERROGATE_CHALLENGER_SECTION,
  INTERROGATE_PRIMARY_REVIEW_SUPPLEMENT,
  interrogateReviewEnabled,
  parseInterrogateFindings,
  parsePrimaryReviewVerdict,
  resolveInterrogateVerdict,
  verifyInterrogateFindings,
} from "./interrogate-review.js";
import { arenaImplementEnabled } from "./arena-implement.js";
import {
  currentJobEnv,
  jobProcessEnv,
  runAfterAgentStageHook,
  runWithJobEnv,
  type JobEnvContext,
} from "./job-env.js";
import {
  jobGhEnvOverlay,
  listGhAccounts,
  prepareJobGhConfigDir,
  resolveGhIdentity,
  withGhAccountPromptRule,
} from "./gh-identity.js";
import { createGhAccountBackstop, ghAuditEnv } from "./gh-account-audit.js";
import { ghIdentityDisabled, jobGithubOwnerRepo } from "./job-gh-context.js";
import { runArenaBuildingStage } from "./arena-building.js";

export type JobCallbacks = {
  onEvent?: (jobId: string, event: JobEvent) => void;
  onPrLinked?: (jobId: string) => void;
  fetchImpl?: FetchFn;
  agentRunner?: AgentRunner;
  watchdogTiming?: WatchdogTiming;
  /** Injectable pre-push CI gate (tests). Defaults to {@link runPrePushCiGate}. */
  prePushCiGate?: typeof runPrePushCiGate;
  /** Injectable per-job gh identity setup (tests). Defaults to {@link prepareJobGhIdentity}. */
  ghIdentity?: (config: RunnerConfig, job: JobRecord) => Promise<JobGhIdentitySetup>;
  /** Test hook: resolve + fetch the PR base branch (#279). */
  syncJobBase?: typeof syncJobBase;
};

type WatchdogTiming = Pick<StageWatchdogOptions, "now" | "tickMs" | "childGraceMs">;

function promptBases(job: JobRecord, worktreePath: string): PromptFileBases {
  return { worktreePath, repoPath: job.input.repoPath };
}

/** Relative prompt paths resolve against the worktree, then repoPath, when the stage runs. */
async function readPromptFile(
  label: string,
  filePath: string,
  fallback: string,
  bases: PromptFileBases,
  job: JobRecord,
  callbacks?: JobCallbacks,
): Promise<string> {
  try {
    const text = await readStagePromptFile(filePath, bases, label);
    return text ?? fallback;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await runnerLog(callbacks, job, `[runner] ${message}`);
    throw err instanceof Error ? err : new Error(message);
  }
}

/** Progress emails (PR opened / pushed). Terminal and attention events go through the outbox. */
async function notify(
  config: RunnerConfig,
  job: JobRecord,
  headline: string,
  fetchImpl?: FetchFn,
): Promise<void> {
  const settings = await loadNotifySettings(config.dataDir);
  const to = resolveNotifyRecipient(config, settings);
  if (!to || !config.resendApiKey) return;
  const html = formatJobEmailHtml({
    headline,
    prUrl: job.prUrl,
    verdict: job.lastVerdict,
    stage: job.stage,
    jobId: job.id,
  });
  const result = await sendResendEmail(
    config.resendApiKey,
    { to, subject: headline, html },
    fetchImpl,
  );
  if (!result.ok) {
    job.error = setJobError(job.error, `email: ${result.error}`);
  }
}

const NOTIFY_STAGES = new Set<JobStage>([
  "approved",
  "changes_remaining",
  "budget_exceeded",
  "failed",
  "stuck",
  "stopped",
  "interrupted",
]);

/**
 * Durable notify for an attention/terminal transition (#277): record it in the outbox, then try
 * one immediate send. Retries, reminders and the email fallback belong to the runner's
 * NotifyService; a delivery problem never fails the job and costs at most one bounded attempt.
 */
async function notifyTransition(
  config: RunnerConfig,
  job: JobRecord,
  cb?: JobCallbacks,
): Promise<void> {
  if (!NOTIFY_STAGES.has(job.stage)) return;
  try {
    const res = await enqueueJobTransition(config, job);
    if (!res.created || !res.record?.deliveries.length) return;
    await deliverDueNotifications(config, {
      jobId: job.id,
      idempotencyKey: res.record.idempotencyKey,
      fetchImpl: cb?.fetchImpl,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await runnerLog(cb, job, `[notify] could not queue notification: ${msg}`).catch(
      () => undefined,
    );
  }
}

async function refreshExtendedWatchdog(config: RunnerConfig, job: JobRecord): Promise<void> {
  try {
    adoptRaisedWatchdog(job, await loadJob(config.dataDir, job.id));
  } catch {
    // A torn or missing read keeps the cap already in memory.
  }
}

function watchdogPolicyForJob(job: JobRecord, settings: Awaited<ReturnType<typeof loadSettings>>) {
  const snap = job.effectiveSnapshot;
  if (snap) {
    return parseWatchdogPolicy({
      inactivityMs: snap.watchdogInactivityMs,
      stageCapMs: snap.watchdogStageCapMs,
      recoveryAttempts: snap.watchdogRecoveryAttempts,
    });
  }
  return settings.watchdog;
}

/** In-flight jobs keep the base ref recorded at creation, not the live Setup value. */
function baseRefSettingsForJob(
  job: JobRecord,
  settings: Awaited<ReturnType<typeof loadSettings>>,
): Awaited<ReturnType<typeof loadSettings>> {
  const snap = job.effectiveSnapshot;
  if (!snap) return settings;
  return { ...settings, defaultBaseBranch: snap.baseRef };
}

/**
 * Re-read the PR's base branch (GitHub `baseRefName`, else `input.base`), fetch it, and record it on
 * the job so merges, scoped CI and file lists use it instead of the repo default (#279). Returns the
 * short base branch name, or null when none is known (callers keep the default base).
 */
async function syncBaseForRound(
  config: RunnerConfig,
  job: JobRecord,
  control: JobControl,
  wt: string,
  callbacks: JobCallbacks | undefined,
): Promise<string | null> {
  const fn = callbacks?.syncJobBase ?? syncJobBase;
  const synced = await fn(job, wt).catch(() => null);
  if (!synced) return baseBranchName(job.prBaseRefName);
  if (synced.previous) {
    await runnerLog(
      callbacks,
      job,
      `[runner] PR base changed ${synced.previous} → ${synced.branch}; diffing and merging against ${synced.ref}.`,
    );
  }
  if (!job.dryRun && !synced.fetched) {
    await runnerLog(
      callbacks,
      job,
      `[runner] git fetch origin ${synced.branch} failed; using the local ${synced.ref}.`,
    );
  }
  await persistJob(config, job, control);
  return synced.branch;
}

async function runAgentStage(
  runner: AgentRunner,
  config: RunnerConfig,
  job: JobRecord,
  control: JobControl,
  settings: Awaited<ReturnType<typeof loadSettings>>,
  stage: "building" | "reviewing" | "fixing",
  opts: Parameters<AgentRunner["run"]>[0],
  timing?: WatchdogTiming,
  runModel?: { key?: keyof ResolvedStageModels; model?: string },
  /** Extra env for the agent process only (local review gh guard); runner gh calls keep theirs. */
  agentEnv?: Record<string, string> | null,
): Promise<{
  code: number;
  output: string;
  outputFormat?: "stream-json" | "text";
  postedToPr?: boolean;
} | null> {
  const policy = () => watchdogPolicyForJob(job, settings);
  const local = isLocalReview(job, settings);
  if (local) {
    opts = { ...opts, prompt: localizeAgentPrompt(opts.prompt, stage) };
    const agentPath = agentEnv?.PATH ?? currentJobEnv()?.agentEnv?.PATH ?? jobProcessEnv().PATH;
    const guard = await ghGuardEnv(config.dataDir, agentPath).catch(() => null);
    if (guard) agentEnv = { ...(agentEnv ?? {}), ...guard };
  }
  if (opts.driverEntry.kind === "openai-compatible" && stage === "reviewing") {
    opts = {
      ...opts,
      prompt: await buildOpenAiCompatibleReviewPrompt({
        prompt: opts.prompt,
        cwd: opts.cwd,
        baseRef: job.baseRef ?? job.prBaseRefName ?? settings.defaultBaseBranch,
        contextLimit: settings.openAiCompatible?.contextLimit ?? 16_384,
      }),
    };
  }
  const prNumber = job.prNumber;
  const watchPr = local && !job.dryRun && prNumber != null;
  const baselineCommentId = watchPr
    ? await fetchLatestPrCommentId(opts.cwd, prNumber).catch(() => undefined)
    : undefined;
  const baselineReviewId = watchPr
    ? await fetchLatestPrReviewId(opts.cwd, prNumber).catch(() => undefined)
    : undefined;
  job.watchdog = job.watchdog ?? {
    lastActivityAt: null,
    stageStartedAt: null,
    recoveryAttemptsUsed: 0,
    lastRecoveryAt: null,
    lastStallReason: null,
  };
  job.watchdog.stageStartedAt = new Date().toISOString();
  job.watchdog.lastActivityAt = job.watchdog.stageStartedAt;
  job.runtime = { waitMode: "agent" };
  const testLoopStage = stage === "building" || stage === "fixing";
  const testLoopDetector: TestLoopDetectorState | null =
    testLoopStage && !isDocsJob(job) ? createTestLoopDetectorState(null) : null;
  let agentPrompt = opts.prompt;
  let testLoopSteerPass = 0;
  const shellTracker: ShellToolTracker = { open: null };
  const procSampler = isComputeJob(job)
    ? createProcessActivitySampler({ now: timing?.now ?? Date.now })
    : null;
  let lastRuntimePersist = 0;
  const syncRuntime = (sample?: { cpuPercent?: number; busiestComm?: string }) => {
    const open = shellTracker.open;
    if (open) {
      const procLabel =
        sample?.busiestComm && sample.cpuPercent != null
          ? `${sample.busiestComm} (${sample.cpuPercent}% CPU)`
          : sample?.busiestComm;
      job.runtime = {
        waitMode: "command",
        command: {
          summary: open.summary,
          detail: open.detail,
          startedAt: new Date(open.startedAtMs).toISOString(),
          processLabel: procLabel,
        },
      };
    } else {
      job.runtime = { waitMode: "agent" };
    }
  };
  const modelKey = runModel?.key ?? stageModelKeyForRun(stage, job.reviewRound);
  const model = runModel?.model ?? modelForActiveStage(job, stage);
  recordActualModel(job, modelKey, model);
  // The serve-side supervisor budgets detached workers per stage from the on-disk clock.
  await persistJob(config, job, control);

  const clock = timing?.now ?? Date.now;
  let testLoopFailDiagnostic: string | null = null;
  let wd!: Awaited<ReturnType<typeof runAgentWithWatchdog<{ code: number; output: string }>>>;

  agentLoop: while (true) {
    let shellQueue: Promise<void> = Promise.resolve();
    const interventionRef = { kind: null as "steer" | "fail" | null };
    wd = await runAgentWithWatchdog(
      {
        ...timing,
        policy,
        refreshPolicy: () => refreshExtendedWatchdog(config, job),
        killChild: () => runner.kill(),
        pollActivity: procSampler
          ? () => {
              const sample = procSampler.sample(runner.agentRootPid());
              if (sample.active) syncRuntime(sample);
              return sample.active;
            }
          : undefined,
        onActivity: () => {
          job.watchdog!.lastActivityAt = new Date().toISOString();
          const t = clock();
          if (t - lastRuntimePersist >= 2_000) {
            lastRuntimePersist = t;
            void persistJob(config, job, control).catch(() => undefined);
          }
        },
        onStall: (reason) => {
          job.watchdog!.lastStallReason = reason;
        },
        onRecovery: () => {
          job.watchdog!.recoveryAttemptsUsed += 1;
          job.watchdog!.lastRecoveryAt = new Date().toISOString();
        },
      },
      async (tap) => {
        const onLine = (line: string) => {
          tap(line);
          const wasOpen = shellTracker.open;
          const shellDone = trackShellToolLine(shellTracker, line, clock());
          syncRuntime();
          job.watchdog!.lastActivityAt = new Date().toISOString();
          if (shellTracker.open !== wasOpen) {
            lastRuntimePersist = clock();
            void persistJob(config, job, control).catch(() => undefined);
          }
          if (shellDone && testLoopDetector && !interventionRef.kind) {
            shellQueue = shellQueue
              .then(async () => {
                if (interventionRef.kind) return;
                const head = await readHeadSha(opts.cwd).catch(() => null);
                noteCodeProgress(testLoopDetector, head);
                const action = onTestLoopShellCompleted(testLoopDetector, shellDone);
                if (action.kind === "none") return;
                interventionRef.kind = action.kind;
                job.watchdog!.lastTestLoopDiagnostic = action.diagnostic;
                if (action.kind === "steer") {
                  job.watchdog!.testLoopSteerAt = new Date().toISOString();
                  control.pushSteer(TEST_LOOP_THRASH_STEER);
                  JobControl.syncSteerQueueForPersist(job, control);
                  await runnerLog(undefined, job, `[runner] ${action.diagnostic}`);
                  getAgentDriverForEntry(opts.driverEntry)?.steer?.(TEST_LOOP_THRASH_STEER, {
                    appendLog: (text: string) =>
                      appendFile(job.logPath, text, "utf8").catch(() => undefined),
                  });
                } else {
                  testLoopFailDiagnostic = action.diagnostic;
                  await runnerLog(undefined, job, `[runner] ${action.diagnostic}`);
                }
                runner.kill();
              })
              .catch(() => undefined);
          }
        };
        runner.on("line", onLine);
        try {
          const prompt = currentJobEnv()?.ghAccount
            ? withGhAccountPromptRule(agentPrompt)
            : agentPrompt;
          const runOpts = { ...opts, prompt, model };
          const run = () =>
            runAgentWithOptionalOpenAiFallback(runner, runOpts, settings, job, stage, (line) =>
              appendFile(job.logPath, line, "utf8").catch(() => undefined),
            );
          const ctx = currentJobEnv();
          const result =
            !agentEnv && !ctx?.agentEnv
              ? await run()
              : await runWithJobEnv(
                  {
                    ...(ctx ?? {}),
                    env: { ...(ctx?.env ?? {}), ...(ctx?.agentEnv ?? {}), ...agentEnv },
                  },
                  run,
                );
          await shellQueue;
          return result;
        } finally {
          await shellQueue;
          runner.off("line", onLine);
          job.runtime = null;
        }
      },
    );

    if (testLoopFailDiagnostic) {
      job.error = setJobError(job.error, testLoopFailDiagnostic);
      return null;
    }
    if (interventionRef.kind === "steer" && testLoopSteerPass < 1 && testLoopDetector && wd.ok) {
      testLoopSteerPass += 1;
      agentPrompt = `${agentPrompt}\n\n--- steer ---\n${TEST_LOOP_THRASH_STEER}`;
      shellTracker.open = null;
      continue agentLoop;
    }
    break agentLoop;
  }

  await runAfterAgentStageHook();
  // Attribute this stage's tokens (#280) before anything can return.
  const usageSplit = await splitTokenUsageFromLog(job.logPath).catch(() => null);
  if (usageSplit) {
    job.tokenUsage = usageSplit.cloud;
    job.tokenUsageLocal = usageSplit.local;
    accountStageTokens(job, stage, usageSplit.cloud);
  }
  if (!wd.ok) {
    job.error = setJobError(job.error, `watchdog: ${wd.reason}`);
    return null;
  }
  let postedToPr = false;
  if (watchPr) {
    const ctxAccount = currentJobEnv()?.ghAccount;
    const login =
      ctxAccount && /^[A-Za-z0-9-]+$/.test(ctxAccount)
        ? ctxAccount
        : await ghCurrentLogin(opts.cwd).catch(() => null);
    const added = await fetchNewPrActivityBy(
      opts.cwd,
      prNumber!,
      login,
      baselineCommentId ?? Number.MAX_SAFE_INTEGER,
      baselineReviewId ?? Number.MAX_SAFE_INTEGER,
    ).catch(() => 0);
    postedToPr = added > 0;
    if (postedToPr) {
      job.postedToPr = true;
      const last = job.roundHistory?.at(-1);
      if (last) last.postedToPr = true;
      await runnerLog(
        undefined,
        job,
        `[runner] Local review: a new PR comment or review appeared during the ${stage} stage even though review output is local. The runner did not post it.`,
      );
      await persistJob(config, job, control).catch(() => undefined);
    }
  }
  const out = postedToPr ? { ...wd.value, postedToPr: true } : wd.value;
  return out;
}

function emit(cb: JobCallbacks | undefined, job: JobRecord, event: JobEvent): void {
  cb?.onEvent?.(job.id, event);
}

async function runnerLog(cb: JobCallbacks | undefined, job: JobRecord, line: string) {
  await appendFile(job.logPath, `${line}\n`, "utf8").catch(() => undefined);
  emit(cb, job, { type: "log", line });
}

const PROVE_EVIDENCE_FAIL =
  "Stage finished without PROVE: EVIDENCE (run the real artifact/tests and include command + output in the agent message).";

/** Custom prompt files do not include default sections; append E2E guidance for code jobs (#306). */
function withCustomE2eTestLoopGuidance(
  prompt: string,
  job: JobRecord,
  promptFile: string | undefined | null,
): string {
  if (isDocsJob(job) || !promptFile?.trim()) return prompt;
  if (promptIncludesE2eTestLoopGuidance(prompt)) return prompt;
  return `${prompt}\n\n${CODE_E2E_TEST_LOOP_GUIDANCE_SECTION}`;
}

/** Default building-stage implementor prompt (docs template or code). Architect + prove sections live in defaults (#247). */
function buildingImplementFallback(job: JobRecord): string {
  if (isDocsJob(job)) {
    const template = isDocsTemplateId(job.input.docsTemplate) ? job.input.docsTemplate : null;
    return resolveDocsImplementPrompt(template);
  }
  return DEFAULT_IMPLEMENT_PROMPT;
}

/** Default implement/fix prompts require real verification output; custom prompt files opt out. */
async function runPrePushGateOrFail(
  config: RunnerConfig,
  job: JobRecord,
  control: JobControl,
  wt: string,
  settings: Awaited<ReturnType<typeof loadSettings>>,
  callbacks: JobCallbacks | undefined,
  stage: "building" | "fixing",
): Promise<boolean> {
  if (job.dryRun && !callbacks?.prePushCiGate) return true;
  const baseRef =
    job.effectiveSnapshot?.baseRef ?? job.baseRef ?? settings.defaultBaseBranch ?? "origin/main";
  job.statusDetail = { phase: "pre_push_ci", reason: `${stage}: scoped CI before push` };
  await persistJob(config, job, control);
  const gateFn = callbacks?.prePushCiGate ?? runPrePushCiGate;
  const gate = await gateFn({
    cwd: wt,
    baseRef,
    job,
    settings,
    onLog: (line) => runnerLog(callbacks, job, line),
  });
  job.statusDetail = null;
  await persistJob(config, job, control);
  if (gate.environmentError) {
    await runnerLog(
      callbacks,
      job,
      `[runner] warning: pre-push CI could not run here (${gate.environmentError}); pushing anyway, GitHub CI still gates the PR.`,
    );
  }
  if (!gate.ok && !gate.skipped) {
    job.error = gate.error ?? "pre-push CI failed";
    await setStage(config, job, "failed", control, callbacks);
    return false;
  }
  if (gate.formatCommit && stage === "fixing" && !job.dryRun) {
    // The fix agent already pushed; push the gate's formatting commit too, or review stops on an
    // unpushed branch (#290). Build pushes in post-build, which picks the commit up.
    const pushed = await pushBranch(wt, job.input.branch, defaultGit);
    if (!pushed.ok) {
      job.error = `pre-push CI: could not push the formatting commit ${gate.formatCommit.slice(0, 7)}: ${pushed.error}`;
      await setStage(config, job, "failed", control, callbacks);
      return false;
    }
    await runnerLog(
      callbacks,
      job,
      `[runner] pre-push CI: pushed formatting commit ${gate.formatCommit.slice(0, 7)}`,
    );
    await noteJobPushedHead(config, job, control, wt);
  }
  return true;
}

/**
 * The job's branch now has `wt`'s HEAD on origin: drop the CI status recorded for an older head
 * and mark it pending for this one, so the watcher polls on its next tick (#290).
 */
async function noteJobPushedHead(
  config: RunnerConfig,
  job: JobRecord,
  control: JobControl,
  wt: string,
): Promise<void> {
  if (job.dryRun) return;
  const head = await defaultGit(wt, ["rev-parse", "HEAD"]).catch(() => null);
  if (!head || head.code !== 0) return;
  if (markCiPendingForPushedHead(job, head.stdout.trim())) {
    await persistJob(config, job, control).catch(() => undefined);
  }
}

async function acceptProveEvidenceOrFail(
  config: RunnerConfig,
  job: JobRecord,
  control: JobControl,
  stage: "building" | "fixing",
  output: string,
  outputFormat: "stream-json" | "text",
  promptFile: string | undefined | null,
  callbacks: JobCallbacks | undefined,
  onReject?: () => void,
): Promise<boolean> {
  if (!proveEvidenceGateApplies(promptFile)) return true;
  // Code dry runs without a prompt file use a placeholder implementor pass (#195).
  if (stage === "building" && job.dryRun && !job.input.promptFile?.trim() && !isDocsJob(job))
    return true;
  if (hasProveEvidence(output, outputFormat)) return true;
  await runnerLog(
    callbacks,
    job,
    `[runner] ${stage} agent exited 0 but produced no PROVE: EVIDENCE block with command output.`,
  );
  job.error = PROVE_EVIDENCE_FAIL;
  onReject?.();
  await setStage(config, job, "failed", control, callbacks);
  return false;
}

function isTransientPersistError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /EPERM|EBUSY|EACCES|Failed to rename temp JSON/i.test(msg);
}

async function persistJob(
  config: RunnerConfig,
  job: JobRecord,
  control: JobControl,
): Promise<void> {
  JobControl.syncSteerQueueForPersist(job, control);
  const usageSplit = await splitTokenUsageFromLog(job.logPath).catch(() => null);
  if (usageSplit) {
    job.tokenUsage = usageSplit.cloud;
    job.tokenUsageLocal = usageSplit.local;
  }
  try {
    await saveJob(config.dataDir, job);
  } catch (err) {
    if (!isTransientPersistError(err)) throw err;
    await appendFile(
      job.logPath,
      `[runner] job state write retry failed: ${err instanceof Error ? err.message : String(err)}\n`,
      "utf8",
    ).catch(() => undefined);
  }
}

const STAGES_CLEAR_ERROR = new Set<JobStage>(["building", "reviewing", "fixing", "approved"]);

/**
 * Token budget checkpoint (#280): when the job has spent its budget, pause at this safe point
 * (`budget_exceeded`, which notifies) and return true. continue_job with a raised tokenBudget
 * resumes at `resumeStage`.
 */
async function pauseIfOverBudget(
  config: RunnerConfig,
  job: JobRecord,
  control: JobControl,
  after: JobBudgetPause["after"],
  resumeStage: JobBudgetPause["resumeStage"],
  cb?: JobCallbacks,
): Promise<boolean> {
  const usageSplit = await splitTokenUsageFromLog(job.logPath).catch(() => null);
  if (usageSplit) {
    job.tokenUsage = usageSplit.cloud;
    job.tokenUsageLocal = usageSplit.local;
  }
  if (!budgetExhausted(job)) return false;
  const used = jobTokensUsed(job);
  const budget = job.tokenBudget ?? 0;
  job.budgetPause = {
    at: new Date().toISOString(),
    budget,
    used,
    resumeStage,
    after,
  };
  await runnerLog(
    cb,
    job,
    `[runner] Token budget reached: ${used} of ${budget} tokens after ${after}. Paused (budget_exceeded); continue_job with a higher tokenBudget resumes at ${resumeStage}.`,
  );
  await setStage(config, job, "budget_exceeded", control, cb);
  emit(cb, job, { type: "done", stage: "budget_exceeded" });
  return true;
}

function stageAgentBinding(
  job: JobRecord,
  settings: Awaited<ReturnType<typeof loadSettings>>,
  stage: "building" | "reviewing" | "fixing",
  opts?: { challenger?: boolean },
): {
  driverId: string;
  driverEntry: NonNullable<ReturnType<typeof findDriverEntry>>;
  outputFormat: "stream-json" | "text";
} {
  const driverId = opts?.challenger
    ? challengerDriverIdForJob(job, settings)
    : driverIdForActiveStage(job, settings, stage);
  const driverEntry = resolveDriverEntryOrDefault(settings, driverId);
  if (!driverEntry) {
    throw new Error(`Unknown driver: ${driverId}`);
  }
  return {
    driverId,
    driverEntry,
    outputFormat: outputFormatForDriverKind(driverEntry.kind),
  };
}

async function setStage(
  config: RunnerConfig,
  job: JobRecord,
  stage: JobStage,
  control: JobControl,
  cb?: JobCallbacks,
): Promise<void> {
  job.stage = stage;
  if (STAGES_CLEAR_ERROR.has(stage)) job.error = null;
  if (stage !== "building") job.statusDetail = null;
  await persistJob(config, job, control);
  emit(cb, job, { type: "stage", stage, reviewRound: job.reviewRound });
  await notifyTransition(config, job, cb);
}

/** Exported for tests; the job loop is the only production caller. */
export async function runFixStage(
  runner: AgentRunner,
  config: RunnerConfig,
  job: JobRecord,
  control: JobControl,
  settings: Awaited<ReturnType<typeof loadSettings>>,
  baseSettings: Awaited<ReturnType<typeof loadSettings>>,
  wt: string,
  callbacks?: JobCallbacks,
): Promise<boolean> {
  const { driverId, driverEntry, outputFormat } = stageAgentBinding(job, settings, "fixing");
  await setStage(config, job, "fixing", control, callbacks);
  const fixBase = await syncBaseForRound(config, job, control, wt, callbacks);
  if (fixBase) baseSettings = baseRefSettingsForJob(job, settings);
  let mergeConflict: Extract<MergeOntoBaseResult, { status: "conflict" }> | null = null;
  if (!job.dryRun) {
    // On conflicts the merge stays in progress and goes to the fix agent instead of failing (#239).
    const merged = await mergeOntoBaseOrConflict(wt, baseSettings);
    if (merged.status === "conflict") {
      mergeConflict = merged;
      const files = merged.files.length ? merged.files.join(", ") : "(none unmerged)";
      await runnerLog(
        callbacks,
        job,
        `[runner] ${merged.resumed ? "Unfinished merge" : `git merge ${merged.base}`} has conflicts in ${files}; handing them to the fix agent.`,
      );
    }
  }
  const fixDefault = isDocsJob(job) ? resolveDocsFixPrompt() : DEFAULT_FIX_PROMPT;
  let fixPrompt = await readPromptFile(
    "fixPromptFile",
    job.input.fixPromptFile ?? "",
    fixDefault,
    promptBases(job, wt),
    job,
    callbacks,
  );
  fixPrompt = withCustomE2eTestLoopGuidance(fixPrompt, job, job.input.fixPromptFile);
  const fixSteer = control.drainSteer();
  const prLabel = job.dryRun ? "(dry run — simulated PR)" : String(job.prUrl);
  const conflictSection =
    (fixBase ? baseBranchPromptSection(fixBase, "fixing") : "") +
    (mergeConflict
      ? `\n\n${mergeConflictFixSection(mergeConflict.base, mergeConflict.files, mergeConflict.resumed)}`
      : "");
  // Local review: the fixer gets the review text here; it is not on the PR.
  const localSection = isLocalReview(job, settings) ? localFixSection(job) : "";
  const fixFull = fixSteer
    ? `${fixPrompt}\n\nPR: ${prLabel}${conflictSection}${localSection}\n\n--- steer ---\n${fixSteer}`
    : `${fixPrompt}\n\nPR: ${prLabel}${conflictSection}${localSection}`;

  const fixRun = await runAgentStage(
    runner,
    config,
    job,
    control,
    settings,
    "fixing",
    {
      cwd: wt,
      prompt: fixFull,
      model: job.model,
      logPath: job.logPath,
      dryRun: job.dryRun,
      outputFormat,
      signal: control.signal,
      driverId,
      driverEntry,
    },
    callbacks?.watchdogTiming,
  );
  const fixOutputFormat = fixRun?.outputFormat ?? outputFormat;
  if (control.stopRequested) {
    runner.kill();
    job.stopRequested = true;
    await setStage(config, job, "stopped", control, callbacks);
    return false;
  }
  if (!fixRun || fixRun.code !== 0) {
    if (!fixRun) {
      job.error = setJobError(job.error, "Watchdog exhausted (fix)");
      await setStage(config, job, "stuck", control, callbacks);
    } else {
      job.error = `fixer exited ${fixRun.code}`;
      await setStage(config, job, "failed", control, callbacks);
    }
    return false;
  }
  if (mergeConflict) {
    const check = await verifyMergeResolved(wt, mergeConflict.files);
    if (!check.ok) {
      const files = (check.files.length ? check.files : mergeConflict.files).join(", ");
      job.error = `Merge of ${mergeConflict.base} was not resolved by the fix agent: ${check.reason}${files ? ` (${files})` : ""}. Resolve the conflicts in ${wt} by merging (not rebasing), commit the merge, push the branch, then continue_job.`;
      await runnerLog(callbacks, job, `[runner] ${job.error}`);
      await setStage(config, job, "failed", control, callbacks);
      return false;
    }
  }
  if (
    !(await acceptProveEvidenceOrFail(
      config,
      job,
      control,
      "fixing",
      fixRun.output,
      fixOutputFormat,
      job.input.fixPromptFile,
      callbacks,
    ))
  ) {
    return false;
  }
  if (isLocalReview(job, settings)) {
    const last = job.roundHistory?.at(-1);
    if (last) {
      last.fixSummary = capFeedback(agentStageFinalText(fixRun.output, fixOutputFormat));
      if (fixRun.postedToPr) last.postedToPr = true;
    }
    if (fixRun.postedToPr) job.postedToPr = true;
    await persistJob(config, job, control).catch(() => undefined);
  }
  if (!(await runPrePushGateOrFail(config, job, control, wt, settings, callbacks, "fixing"))) {
    return false;
  }
  if (!(await ensurePushedBeforeReview(config, job, wt, control, callbacks))) return false;
  if (!job.dryRun) {
    await notify(config, job, `PR pushed after fix round ${job.reviewRound}`, callbacks?.fetchImpl);
  }
  return true;
}

async function ensurePushedBeforeReview(
  config: RunnerConfig,
  job: JobRecord,
  wt: string,
  control: JobControl,
  callbacks?: JobCallbacks,
): Promise<boolean> {
  if (job.dryRun) return true;
  if (!(await worktreePathExists(wt))) {
    const repoRoot = job.input.repoPath?.trim();
    const onOrigin = repoRoot != null && (await branchExistsOnOrigin(repoRoot, job.input.branch));
    job.error = onOrigin
      ? `Job worktree is missing (${wt}) but origin already has branch ${job.input.branch}. Use continue_job to recreate the checkout.`
      : `Job worktree is missing (${wt}). Use continue_job to recreate the checkout.`;
    await setStage(config, job, "stuck", control, callbacks);
    return false;
  }
  const sync = await isBranchSyncedWithOrigin(wt, job.input.branch);
  if (sync.ok) {
    await noteJobPushedHead(config, job, control, wt);
    return true;
  }
  const prefix = /missing|diverged|force-push/i.test(sync.reason)
    ? sync.reason
    : `Branch not pushed to origin before review: ${sync.reason}`;
  job.error = prefix;
  await setStage(config, job, "stuck", control, callbacks);
  return false;
}

function challengerBriefForJob(job: JobRecord): string {
  return isDocsJob(job) ? DOCS_INTERROGATE_CHALLENGER_SECTION : CODE_INTERROGATE_CHALLENGER_SECTION;
}

export { jobGithubOwnerRepo };

export type JobGhIdentitySetup =
  | { kind: "none"; reason?: string }
  | { kind: "ok"; ctx: JobEnvContext; finish: () => Promise<void> }
  | { kind: "failed"; error: string };

/**
 * Resolve the gh account for this job's repo and build its isolated env (#274). Dry runs and
 * non-GitHub repos skip it; `PRGENIE_RUNNER_GH_IDENTITY=off` restores the old global behavior.
 */
export async function prepareJobGhIdentity(
  config: RunnerConfig,
  job: JobRecord,
  log: (line: string) => Promise<void> = async () => undefined,
): Promise<JobGhIdentitySetup> {
  if (job.dryRun) return { kind: "none", reason: "dry run" };
  if (ghIdentityDisabled()) {
    return { kind: "none", reason: "PRGENIE_RUNNER_GH_IDENTITY=off" };
  }
  const ownerRepo = await jobGithubOwnerRepo(job);
  if (!ownerRepo) return { kind: "none", reason: "not a GitHub repo" };
  const settings = await loadSettings(config.dataDir);
  const resolved = await resolveGhIdentity({ ownerRepo, accountsMap: settings.githubAccounts });
  if (!resolved.ok) return { kind: "failed", error: resolved.error };
  const configDir = await prepareJobGhConfigDir(config.dataDir, job.id);
  const startActive = (await listGhAccounts()).active;
  const audit = await ghAuditEnv(config.dataDir, job.id).catch(() => null);
  await log(
    `[runner] GitHub: using gh account ${resolved.account} for ${ownerRepo} ` +
      `(${resolved.source}${resolved.readOnly ? ", read-only: pushes will fail" : ""}); ` +
      `job gh config isolated at ${configDir}`,
  );
  // Never fight the user's own `gh auth switch`: only undo a global switch this job's agent made,
  // as recorded by the gh audit shim; otherwise log and leave it (#286).
  const restore = createGhAccountBackstop({
    startActive,
    auditFile: audit?.auditFile ?? null,
    log,
  });
  return {
    kind: "ok",
    ctx: {
      env: jobGhEnvOverlay(resolved.token, configDir, resolved.account),
      ...(audit ? { agentEnv: audit.env } : {}),
      ghAccount: resolved.account,
      afterAgentStage: restore,
    },
    finish: restore,
  };
}

export async function runJobLoop(
  config: RunnerConfig,
  job: JobRecord,
  control: JobControl,
  callbacks?: JobCallbacks,
): Promise<void> {
  const log = (line: string) => runnerLog(callbacks, job, line);
  let setup: JobGhIdentitySetup;
  try {
    setup = callbacks?.ghIdentity
      ? await callbacks.ghIdentity(config, job)
      : await prepareJobGhIdentity(config, job, log);
  } catch (err) {
    setup = { kind: "failed", error: err instanceof Error ? err.message : String(err) };
  }
  if (setup.kind === "failed") {
    job.error = setup.error;
    await log(`[runner] job failed: ${setup.error}`).catch(() => undefined);
    await setStage(config, job, "failed", control, callbacks);
    return;
  }
  if (setup.kind === "none") return runJobLoopInner(config, job, control, callbacks);
  const { ctx, finish } = setup;
  return runWithJobEnv(ctx, async () => {
    try {
      await runJobLoopInner(config, job, control, callbacks);
    } finally {
      await finish().catch(() => undefined);
    }
  });
}

async function runJobLoopInner(
  config: RunnerConfig,
  job: JobRecord,
  control: JobControl,
  callbacks?: JobCallbacks,
): Promise<void> {
  const runner = callbacks?.agentRunner ?? new AgentRunner();
  control.registerKill(() => runner.kill());
  runner.on("line", (line: string) => {
    emit(callbacks, job, { type: "log", line });
  });

  const checkStop = async (): Promise<boolean> => {
    if (control.stopRequested) {
      runner.kill();
      job.stopRequested = true;
      await setStage(config, job, "stopped", control, callbacks);
      return true;
    }
    return false;
  };

  try {
    if (job.preflightWarnings?.length) {
      for (const line of job.preflightWarnings) {
        emit(callbacks, job, { type: "log", line: `[preflight] ${line}` });
      }
    }
    const settings = await loadSettings(config.dataDir);
    let baseSettings = baseRefSettingsForJob(job, settings);
    const jobDriver = resolveDriverEntryOrDefault(settings, job.driverId);
    if (!jobDriver) {
      job.error = `Unknown driver: ${job.driverId}`;
      await setStage(config, job, "failed", control, callbacks);
      return;
    }
    const buildAgent = stageAgentBinding(job, settings, "building");

    let repoRoot = job.input.repoPath;
    if (job.input.remote && !repoRoot) {
      const dest = cursorWorktreeDir(job.repoSlug, `${job.id}-src`);
      await cloneRepo(job.input.remote, dest);
      repoRoot = dest;
      job.input.repoPath = dest;
    }
    if (!repoRoot) {
      job.error = "repoPath or remote required";
      await setStage(config, job, "failed", control, callbacks);
      return;
    }

    let wt = repoRoot;
    if (job.dryRun) {
      job.worktreePath = repoRoot;
      await persistJob(config, job, control);
    } else {
      job.runtime = {
        waitMode: "command",
        command: {
          summary: "git worktree add",
          detail: job.input.branch,
          startedAt: new Date().toISOString(),
        },
      };
      await persistJob(config, job, control);
      const wtResult = await ensureWorktree(repoRoot, job.id, job.input.branch, baseSettings, {
        dataDir: config.dataDir,
      });
      wt = wtResult.path;
      job.worktreePath = wt;
      job.baseRef = wtResult.baseRef;
      job.baseSha = wtResult.baseSha;
      if (job.effectiveSnapshot) job.effectiveSnapshot.baseRef = wtResult.baseRef;
      job.runtime = null;
      await persistJob(config, job, control);
    }

    if (!job.dryRun && !job.prUrl) {
      const existingPr = await findPrForBranch(wt, job.input.branch, job.repoSlug);
      if (existingPr) {
        job.prUrl = existingPr.url;
        job.prNumber = existingPr.number;
        await persistJob(config, job, control);
        if (await syncBaseForRound(config, job, control, wt, callbacks)) {
          baseSettings = baseRefSettingsForJob(job, settings);
        }
        emit(callbacks, job, { type: "pr", url: existingPr.url });
        callbacks?.onPrLinked?.(job.id);
      }
    }

    // --- building / implementor (runs for new prompts even when an open PR was adopted) ---
    if (job.stage === "building") {
      const skipImplementor = Boolean(job.postBuildPendingPr);
      if (!skipImplementor) {
        let prompt: string;
        const bases = promptBases(job, wt);
        if (job.dryRun && !job.input.promptFile?.trim() && !isDocsJob(job)) {
          prompt = DRY_RUN_PLACEHOLDER_PROMPT;
        } else {
          prompt = await readPromptFile(
            "promptFile",
            job.input.promptFile,
            buildingImplementFallback(job),
            bases,
            job,
            callbacks,
          );
          prompt = withCustomE2eTestLoopGuidance(prompt, job, job.input.promptFile);
        }
        const inputBase = baseBranchName(job.input.base);
        if (inputBase) {
          prompt += `\n\nBase branch: \`${inputBase}\`. Open the PR against it (\`gh pr create --draft --base ${inputBase}\`) and diff with \`git diff origin/${inputBase}...HEAD\`.`;
        }
        const steer = control.drainSteer();
        const fullPrompt = steer ? `${prompt}\n\n--- steer ---\n${steer}` : prompt;
        const arena = arenaImplementEnabled(job, settings);
        if (arena) {
          const buildModel = modelForActiveStage(job, "building");
          const repoRoot = job.input.repoPath;
          const arenaResult = await runArenaBuildingStage({
            job,
            settings,
            dataDir: config.dataDir,
            repoRoot,
            mainWorktree: wt,
            taskPrompt: fullPrompt,
            outputFormat: buildAgent.outputFormat,
            buildModel,
            onLog: (line) => runnerLog(callbacks, job, line),
            runCandidate: (_index, cwd, candidatePrompt, model) =>
              runAgentStage(
                runner,
                config,
                job,
                control,
                settings,
                "building",
                {
                  cwd,
                  prompt: candidatePrompt,
                  model,
                  logPath: job.logPath,
                  dryRun: job.dryRun,
                  outputFormat: buildAgent.outputFormat,
                  signal: control.signal,
                  driverId: buildAgent.driverId,
                  driverEntry: buildAgent.driverEntry,
                },
                callbacks?.watchdogTiming,
                { key: "build", model },
              ),
            runSynthesis: (cwd, synthesisPrompt, model) =>
              runAgentStage(
                runner,
                config,
                job,
                control,
                settings,
                "building",
                {
                  cwd,
                  prompt: synthesisPrompt,
                  model,
                  logPath: job.logPath,
                  dryRun: job.dryRun,
                  outputFormat: buildAgent.outputFormat,
                  signal: control.signal,
                  driverId: buildAgent.driverId,
                  driverEntry: buildAgent.driverEntry,
                },
                callbacks?.watchdogTiming,
                { key: "build", model },
              ),
          });
          if (await checkStop()) return;
          if (!arenaResult.ok) {
            job.error = arenaResult.error;
            job.postBuildPendingPr = false;
            await setStage(config, job, "failed", control, callbacks);
            return;
          }
        } else {
          const baseRun = {
            cwd: wt,
            prompt: fullPrompt,
            model: job.model,
            logPath: job.logPath,
            dryRun: job.dryRun,
            outputFormat: buildAgent.outputFormat,
            signal: control.signal,
            driverId: buildAgent.driverId,
            driverEntry: buildAgent.driverEntry,
          };
          const result = await runAgentStage(
            runner,
            config,
            job,
            control,
            settings,
            "building",
            baseRun,
            callbacks?.watchdogTiming,
          );
          if (await checkStop()) return;
          if (!result || result.code !== 0) {
            if (!result) {
              job.error = setJobError(job.error, "Watchdog exhausted (build)");
              await setStage(config, job, "stuck", control, callbacks);
              return;
            }
            job.error = `implementor exited ${result.code}`;
            job.postBuildPendingPr = false;
            await setStage(config, job, "failed", control, callbacks);
            return;
          }
          if (
            !(await acceptProveEvidenceOrFail(
              config,
              job,
              control,
              "building",
              result.output,
              result.outputFormat ?? buildAgent.outputFormat,
              job.input.promptFile,
              callbacks,
              () => {
                job.postBuildPendingPr = false;
              },
            ))
          ) {
            return;
          }
        }
        if (
          !(await runPrePushGateOrFail(config, job, control, wt, settings, callbacks, "building"))
        ) {
          job.postBuildPendingPr = false;
          return;
        }
        job.postBuildPendingPr = true;
        await persistJob(config, job, control);
      }

      let pr: Awaited<ReturnType<typeof findPrForBranch>> = null;
      if (!job.dryRun) {
        if (job.prUrl && job.prNumber != null) {
          pr = { url: job.prUrl, number: job.prNumber };
        } else {
          pr = await findPrForBranch(wt, job.input.branch, job.repoSlug);
        }
      }
      let ensurePrError: string | undefined;
      if (!job.dryRun && jobExpectsPr(job.input)) {
        const postBuildLog = async (line: string) => {
          const full = line.startsWith("[runner]") ? line : `[runner] ${line}`;
          await runnerLog(callbacks, job, full);
        };
        const setWait = (detail: NonNullable<JobRecord["statusDetail"]>) => {
          job.statusDetail = detail;
          void persistJob(config, job, control).catch(() => undefined);
        };
        await postBuildLog("post-build: starting commit, push, and PR link");
        job.statusDetail = { phase: "post_build_pr", reason: "post-build: commit/push/PR" };
        await persistJob(config, job, control);
        const ensured = await ensureDraftPrAfterBuild(
          {
            cwd: wt,
            branch: job.input.branch,
            title: job.title || job.input.branch,
            repoSlug: job.repoSlug,
            prUrl: job.prUrl,
            base: baseBranchName(job.input.base) ?? undefined,
          },
          { git: defaultGit, gh: defaultGh },
          {
            log: (line) => void postBuildLog(line),
            onWait: (info) => {
              const until =
                info.untilIso ??
                (info.resetAtEpochSec != null
                  ? new Date(info.resetAtEpochSec * 1000).toISOString()
                  : undefined);
              setWait({
                phase: "post_build_pr",
                reason: info.reason,
                ...(until ? { until } : {}),
              });
            },
          },
        );
        job.statusDetail = null;
        await persistJob(config, job, control);
        if (ensured.ok) {
          pr = ensured.pr;
          await noteJobPushedHead(config, job, control, wt);
          await postBuildLog(`opened or adopted draft PR after build: ${pr.url}`);
        } else {
          ensurePrError = ensured.error;
          await postBuildLog(`could not open PR after build: ${ensured.error}`);
        }
      }
      if (!pr) {
        if (!job.dryRun) {
          const noPr = resolvePostBuildNoPr(job.input);
          if (noPr.kind === "complete") {
            job.error = null;
            await setStage(config, job, "approved", control, callbacks);
            emit(callbacks, job, { type: "done", stage: "approved" });
            return;
          }
          const branchMatchesBase = await branchHasNoCommitsBeyondBase(wt, baseSettings);
          let errorText = resolvePostBuildNoPrError({
            input: job.input,
            ensureError: ensurePrError,
            branchMatchesBase,
          });
          if (errorText === NO_PR_GUARD_MESSAGE) {
            const diagnosis = await diagnosePrSetupIssues(repoRoot);
            errorText = enrichNoPrGuardMessage(errorText, diagnosis);
          }
          job.error = errorText;
          if (isTransientPrEnsureError(ensurePrError)) {
            job.postBuildPendingPr = true;
            await setStage(config, job, "failed", control, callbacks);
            return;
          }
          job.postBuildPendingPr = true;
          await setStage(config, job, "stuck", control, callbacks);
          return;
        }
      } else {
        job.prUrl = pr.url;
        job.prNumber = pr.number;
        job.postBuildPendingPr = false;
        await persistJob(config, job, control);
        emit(callbacks, job, { type: "pr", url: pr.url });
        callbacks?.onPrLinked?.(job.id);
        await notify(config, job, `PR opened/updated: ${job.input.branch}`, callbacks?.fetchImpl);
      }
    }

    if (!(await ensurePushedBeforeReview(config, job, wt, control, callbacks))) return;

    // The stage that ran right before the first budget check (#286): a continue_job fix pass at
    // round 0 is a fix, not a build.
    let lastStageRan: JobBudgetPause["after"] =
      job.stage === "building" || job.reviewRound === 0 ? "building" : "fixing";
    if (job.stage === "fixing" && job.prUrl) {
      lastStageRan = "fixing";
      const ok = await runFixStage(
        runner,
        config,
        job,
        control,
        settings,
        baseSettings,
        wt,
        callbacks,
      );
      if (!ok) return;
    }

    while (job.reviewRound <= job.maxRounds) {
      if (await checkStop()) return;
      if (await pauseIfOverBudget(config, job, control, lastStageRan, "reviewing", callbacks)) {
        return;
      }

      job.reviewRound += 1;
      await setStage(config, job, "reviewing", control, callbacks);
      const reviewBase = await syncBaseForRound(config, job, control, wt, callbacks);
      if (reviewBase) baseSettings = baseRefSettingsForJob(job, settings);
      const reviewBaselineCommentId =
        !job.dryRun && job.prNumber != null
          ? await fetchLatestPrCommentId(wt, job.prNumber)
          : undefined;
      const reviewBaselineReviewId =
        !job.dryRun && job.prNumber != null
          ? await fetchLatestPrReviewId(wt, job.prNumber)
          : undefined;
      const reviewRoundStartedAt = new Date().toISOString();

      const reviewFallback = isDocsJob(job) ? DOCS_REVIEW_PROMPT : DEFAULT_REVIEW_PROMPT;
      const reviewPromptRaw = await readPromptFile(
        "reviewPromptFile",
        job.input.reviewPromptFile ?? "",
        reviewFallback,
        promptBases(job, wt),
        job,
        callbacks,
      );
      const interrogate = interrogateReviewEnabled(job, settings);
      const scopedOn = !job.dryRun && scopedReviewEnabled(job, settings);
      let reviewPrompt = reviewPromptRaw + reviewRoundSupplement(job.reviewRound);
      if (reviewBase) reviewPrompt += baseBranchPromptSection(reviewBase, "reviewing");
      if (interrogate) reviewPrompt += INTERROGATE_PRIMARY_REVIEW_SUPPLEMENT;
      if (scopedOn) reviewPrompt += SCOPED_REVIEW_SUPPLEMENT;
      const localReview = isLocalReview(job, settings);
      if (localReview) {
        reviewPrompt = reviewPrompt + priorLocalFeedbackSection(job);
      }
      let interrogateVerified = 0;
      let interrogateCombined: string | null = null;
      const reviewSteer = control.drainSteer();
      const prLabel = job.dryRun ? "(dry run — simulated PR)" : String(job.prUrl);
      const reviewFull = reviewSteer
        ? `${reviewPrompt}\n\nPR: ${prLabel}\n\n--- steer ---\n${reviewSteer}`
        : `${reviewPrompt}\n\nPR: ${prLabel}`;

      const reviewAgent = stageAgentBinding(job, settings, "reviewing");
      const reviewRun = await runAgentStage(
        runner,
        config,
        job,
        control,
        settings,
        "reviewing",
        {
          cwd: wt,
          prompt: reviewFull,
          model: job.model,
          logPath: job.logPath,
          dryRun: job.dryRun,
          outputFormat: reviewAgent.outputFormat,
          signal: control.signal,
          driverId: reviewAgent.driverId,
          driverEntry: reviewAgent.driverEntry,
        },
        callbacks?.watchdogTiming,
      );
      const reviewOutputFormat = reviewRun?.outputFormat ?? reviewAgent.outputFormat;
      if (await checkStop()) return;
      if (!reviewRun || reviewRun.code !== 0) {
        if (!reviewRun) {
          job.error = setJobError(job.error, "Watchdog exhausted (review)");
          await setStage(config, job, "stuck", control, callbacks);
          return;
        }
        job.error = `reviewer exited ${reviewRun.code}`;
        await setStage(config, job, "failed", control, callbacks);
        return;
      }

      let verdict: Verdict | null = null;
      if (job.dryRun) {
        verdict = job.reviewRound >= job.maxRounds ? "APPROVE" : "CHANGES";
      } else if (job.prNumber != null) {
        const prNumber = job.prNumber;
        // Local review reads the verdict from the reviewer's own message only and never mirrors.
        const githubVerdict = localReview
          ? null
          : await fetchPrVerdictSince(wt, prNumber, {
              sinceIso: reviewRoundStartedAt,
              afterCommentId: reviewBaselineCommentId,
              afterReviewId: reviewBaselineReviewId,
            });
        const resolved = await resolveReviewVerdict({
          githubVerdict,
          reviewOutput: reviewRun.output,
          outputFormat: reviewOutputFormat,
          mirrorToPr:
            interrogate || localReview ? undefined : (body) => postPrComment(wt, prNumber, body),
          log: (line) => runnerLog(callbacks, job, line),
          localReview,
        });
        verdict = resolved?.verdict ?? null;

        if (interrogate) {
          const primaryText = reviewerFinalText(reviewRun.output, reviewOutputFormat);
          const primaryVerdict =
            verdict ?? parsePrimaryReviewVerdict(reviewRun.output, reviewOutputFormat);
          if (!primaryVerdict) {
            job.error =
              "Primary reviewer did not return VERDICT: APPROVE or VERDICT: CHANGES in the local message (interrogate mode)";
            await setStage(config, job, "failed", control, callbacks);
            return;
          }
          await runnerLog(
            callbacks,
            job,
            `[runner] Interrogate: running challenger model (${challengerModelForJob(job)}).`,
          );
          const challengerBrief = challengerBriefForJob(job);
          const challengerPrompt = `${challengerBrief}\n\nPR: ${prLabel}\n\n--- primary review (context) ---\n${primaryText}`;
          const challengerAgent = stageAgentBinding(job, settings, "reviewing", {
            challenger: true,
          });
          const challengerRun = await runAgentStage(
            runner,
            config,
            job,
            control,
            settings,
            "reviewing",
            {
              cwd: wt,
              prompt: challengerPrompt,
              model: challengerModelForJob(job),
              logPath: job.logPath,
              dryRun: job.dryRun,
              outputFormat: challengerAgent.outputFormat,
              signal: control.signal,
              driverId: challengerAgent.driverId,
              driverEntry: challengerAgent.driverEntry,
            },
            callbacks?.watchdogTiming,
            { key: "challenger", model: challengerModelForJob(job) },
          );
          const challengerOutputFormat =
            challengerRun?.outputFormat ?? challengerAgent.outputFormat;
          if (await checkStop()) return;
          if (!challengerRun || challengerRun.code !== 0) {
            job.error = challengerRun
              ? `challenger reviewer exited ${challengerRun.code}`
              : "Watchdog exhausted (challenger review)";
            await setStage(config, job, challengerRun ? "failed" : "stuck", control, callbacks);
            return;
          }
          const challengerText = reviewerFinalText(challengerRun.output, challengerOutputFormat);
          const parsed = parseInterrogateFindings(challengerText);
          const verifiedRound = await verifyInterrogateFindings(wt, parsed);
          verifiedRound.dropped.selfReportedCount = challengerDroppedSelfReport(
            challengerText,
            challengerOutputFormat,
          );
          verdict = resolveInterrogateVerdict(primaryVerdict, verifiedRound.verified);
          interrogateVerified = verifiedRound.verified.length;
          const combined = buildCombinedInterrogateComment({
            primaryText,
            verified: verifiedRound.verified,
            dropped: verifiedRound.dropped,
            verdict,
          });
          interrogateCombined = combined;
          const posted = localReview
            ? false
            : await postPrComment(wt, prNumber, combined).catch(() => false);
          await runnerLog(
            callbacks,
            job,
            `[runner] Interrogate: ${verifiedRound.verified.length} verified finding(s); ` +
              `${verifiedRound.dropped.runnerDroppedCount} dropped on re-run; ` +
              (localReview
                ? "kept the combined review local."
                : posted
                  ? "posted combined review comment."
                  : "could not post combined review comment."),
          );
        }
      }

      if (!verdict) {
        job.error =
          "Reviewer did not post or return VERDICT: APPROVE or VERDICT: CHANGES (checked PR comments, PR reviews, and the reviewer's final message)";
        await setStage(config, job, "failed", control, callbacks);
        return;
      }
      const reviewerText = reviewerFinalText(reviewRun.output, reviewOutputFormat);
      let scoped: ScopedFindings | null = null;
      let scopedApprove = false;
      if (scopedOn && job.prNumber != null) {
        // Scoped review (#280): out-of-scope follow-ups are filed, never blocking.
        scoped = parseScopedFindings(reviewerText);
        if (interrogateVerified === 0) {
          const r = resolveScopedVerdict(verdict, scoped);
          verdict = r.verdict;
          scopedApprove = r.scopedApprove;
        }
        const fresh = newFollowUps(job, scoped.followUps);
        const prNumber = job.prNumber;
        const followSlug = repoSlugFromPrUrl(job.prUrl);
        await fileFollowUps(
          job,
          job.reviewRound,
          fresh,
          localReview ? "local" : followUpTargetFor(job, settings),
          scopedApprove,
          {
            createIssue: (issue) => restCreateIssue(wt, issue, followSlug, ghRaw),
            postComment: (body) => postPrComment(wt, prNumber, body),
            log: (line) => runnerLog(callbacks, job, line),
          },
        ).catch(() => undefined);
        if (scopedApprove) {
          await runnerLog(
            callbacks,
            job,
            "[runner] Scoped review: no in-scope findings; treating the round as VERDICT: APPROVE.",
          );
        }
      }
      let postedToPr = Boolean(reviewRun.postedToPr) || Boolean(job.postedToPr);
      if (localReview && !job.dryRun && job.prNumber != null) {
        // Whole review window (primary + challenger). Only the job's own account counts (#286).
        const ctxAccount = currentJobEnv()?.ghAccount;
        const login =
          ctxAccount && /^[A-Za-z0-9-]+$/.test(ctxAccount)
            ? ctxAccount
            : await ghCurrentLogin(wt).catch(() => null);
        const added = await fetchNewPrActivityBy(
          wt,
          job.prNumber,
          login,
          reviewBaselineCommentId ?? Number.MAX_SAFE_INTEGER,
          reviewBaselineReviewId ?? Number.MAX_SAFE_INTEGER,
        ).catch(() => 0);
        if (added > 0) postedToPr = true;
        if (postedToPr) {
          job.postedToPr = true;
          await runnerLog(
            callbacks,
            job,
            "[runner] Local review: a new PR comment or review appeared during the review stage even though review output is local. The runner did not post it; check the reviewer prompt.",
          );
        }
      }
      job.lastVerdict = verdict;
      await recordReviewRound(job, {
        verdict,
        reviewerText,
        cwd: wt,
        headSha: job.dryRun ? null : await readHeadSha(wt).catch(() => null),
        ...(localReview
          ? { feedback: capFeedback(interrogateCombined ?? reviewerText), postedToPr }
          : {}),
        ...(scoped?.structured
          ? {
              findings: scoped.inScope,
              followUps: scoped.followUps.map((f) => f.title),
              scopedApprove,
            }
          : {}),
      }).catch(() => undefined);
      await persistJob(config, job, control);

      if (verdict === "APPROVE") {
        if (!job.dryRun) {
          const prView = await fetchPrViewInfo(wt, {
            prNumber: job.prNumber,
            branch: job.input.branch,
            prUrl: job.prUrl,
          });
          job.approveHeadSha = prView?.headRefOid ?? (await readHeadSha(wt));
        } else {
          job.approveHeadSha = await readHeadSha(wt);
        }
        await setStage(config, job, "approved", control, callbacks);
        await persistJob(config, job, control);
        emit(callbacks, job, { type: "done", stage: "approved" });
        callbacks?.onPrLinked?.(job.id);
        return;
      }

      // CHANGES
      if (job.reviewRound >= job.maxRounds) {
        await setStage(config, job, "changes_remaining", control, callbacks);
        emit(callbacks, job, { type: "done", stage: "changes_remaining" });
        return;
      }
      if (await pauseIfOverBudget(config, job, control, "reviewing", "fixing", callbacks)) return;

      if (
        !(await runFixStage(runner, config, job, control, settings, baseSettings, wt, callbacks))
      ) {
        return;
      }
      if (await checkStop()) return;
      lastStageRan = "fixing";
      // loop continues to next review round
    }
  } catch (err) {
    job.error = setJobError(job.error, err instanceof Error ? err.message : String(err));
    // Keep the reason in the job log too: continue_job clears job.error (#239).
    await runnerLog(callbacks, job, `[runner] job failed: ${job.error}`).catch(() => undefined);
    await setStage(config, job, "failed", control, callbacks);
  } finally {
    if (!job.dryRun && job.worktreePath && (job.stage === "failed" || job.stage === "stopped")) {
      await maybeCleanupJobWorktree(config, job);
    }
  }
}

export async function jobSnapshot(config: RunnerConfig, job: JobRecord) {
  const { enrichJobPublicView } = await import("./job-api-view.js");
  void config;
  return enrichJobPublicView(job, { logTail: await readLogTail(job.logPath) });
}
