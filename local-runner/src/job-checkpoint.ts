/**
 * Round-cap checkpoint (#277). `changes_remaining` is a checkpoint, not a stop: the event carries
 * what a PM bot needs to judge looping, plus the one continue_job call that resumes fix→review.
 * Policy `wait` (default) waits for that call and sends reminders; `auto` continues on its own
 * after a timeout unless loop detection flags repeats or the hard round ceiling is reached.
 */
import type { JobRecord, CheckpointPolicy, JobRoundSummary } from "./types.js";
import { assessLoop, type LoopAssessment } from "./round-history.js";
import { MAX_ROUNDS_MAX } from "./runner-policy.js";

export type CheckpointContinueCall = {
  tool: "continue_job";
  args: { id: string; extraRounds: number };
  http: { method: "POST"; path: string; body: { extraRounds: number } };
};

export type CheckpointInfo = {
  policy: CheckpointPolicy["mode"];
  rounds: JobRoundSummary[];
  loop: LoopAssessment;
  /** Absolute round ceiling for this job (policy maxTotalRounds, never above 10). */
  ceiling: number;
  /** Rounds that can still be added before the ceiling. */
  remainingRounds: number;
  /** null when loop detection flagged repeats or the ceiling is reached. */
  suggestedExtraRounds: number | null;
  /** Ready-to-use call; null when no rounds can be added. */
  continue: CheckpointContinueCall | null;
  /** `auto` policy: when the runner will continue on its own (null = it will wait). */
  autoContinueAt: string | null;
  /** Why the runner is waiting for a human/PM instead of auto-continuing. */
  waitReason: string | null;
  reminderIntervalMs: number;
  maxReminders: number;
};

export function checkpointCeiling(policy: CheckpointPolicy): number {
  return Math.max(1, Math.min(MAX_ROUNDS_MAX, policy.maxTotalRounds));
}

export function continueCall(jobId: string, extraRounds: number): CheckpointContinueCall {
  return {
    tool: "continue_job",
    args: { id: jobId, extraRounds },
    http: {
      method: "POST",
      path: `/api/jobs/${encodeURIComponent(jobId)}/continue`,
      body: { extraRounds },
    },
  };
}

export function buildCheckpointInfo(
  job: JobRecord,
  policy: CheckpointPolicy,
  stageChangedAtMs: number,
): CheckpointInfo {
  const rounds = job.roundHistory ?? [];
  const loop = assessLoop(rounds);
  const ceiling = checkpointCeiling(policy);
  const remainingRounds = Math.max(0, ceiling - job.maxRounds);
  const extra = Math.min(policy.autoExtraRounds, remainingRounds);
  let waitReason: string | null = null;
  if (remainingRounds <= 0) {
    waitReason = `Round ceiling reached (${job.maxRounds}/${ceiling}); a human should review the PR`;
  } else if (loop.suspected) {
    waitReason = `Loop detection flagged repeats: ${loop.reasons.join("; ")}. Waiting for review before continuing`;
  } else if (policy.mode === "wait") {
    waitReason = "Checkpoint policy is wait: continue_job when the rounds look productive";
  }
  const auto = policy.mode === "auto" && !waitReason;
  return {
    policy: policy.mode,
    rounds,
    loop,
    ceiling,
    remainingRounds,
    suggestedExtraRounds: loop.suspected || remainingRounds <= 0 ? null : extra,
    continue: remainingRounds > 0 ? continueCall(job.id, Math.max(1, extra)) : null,
    autoContinueAt: auto
      ? new Date(stageChangedAtMs + policy.autoContinueAfterMs).toISOString()
      : null,
    waitReason,
    reminderIntervalMs: policy.reminderIntervalMs,
    maxReminders: policy.maxReminders,
  };
}

/** Runtime state kept on the checkpoint's outbox record. */
export type CheckpointState = {
  reminders: number;
  lastReminderAt: string | null;
  autoContinue: {
    status: "started" | "done" | "failed";
    at: string;
    extraRounds: number;
    error?: string;
  } | null;
};

export type CheckpointAction =
  | { kind: "none" }
  | { kind: "auto_continue"; extraRounds: number }
  | { kind: "remind"; reminder: number };

/** What a tick should do for a waiting checkpoint (pure; the caller claims it under the lock). */
export function decideCheckpointAction(
  info: CheckpointInfo,
  state: CheckpointState,
  stageChangedAtMs: number,
  nowMs: number,
): CheckpointAction {
  const autoAt = info.autoContinueAt ? Date.parse(info.autoContinueAt) : NaN;
  if (
    !state.autoContinue &&
    Number.isFinite(autoAt) &&
    nowMs >= autoAt &&
    info.suggestedExtraRounds
  ) {
    return { kind: "auto_continue", extraRounds: info.suggestedExtraRounds };
  }
  // Auto pending: stay quiet until it is due (the first event already said when).
  if (!state.autoContinue && Number.isFinite(autoAt) && nowMs < autoAt) return { kind: "none" };
  // An auto-continue in flight (or just done) is not waiting; a failed one falls back to reminders.
  if (state.autoContinue && state.autoContinue.status !== "failed") return { kind: "none" };
  if (state.reminders >= info.maxReminders) return { kind: "none" };
  const last = state.lastReminderAt ? Date.parse(state.lastReminderAt) : stageChangedAtMs;
  if (nowMs - last >= info.reminderIntervalMs) {
    return { kind: "remind", reminder: state.reminders + 1 };
  }
  return { kind: "none" };
}
