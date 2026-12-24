import type { ShellCommandRecord } from "./stream-json-log.js";

export type TestLoopDetectorClock = () => number;

export type TestLoopDetectorPolicy = {
  /** Shell runs at or above this duration count as a "long" test invocation. */
  longTestRunMs: number;
  /** Long test runs without code progress before steer (incident had many 5–15 min runs). */
  longTestRunsBeforeSteer: number;
  /** Cumulative test-command time without progress before steer (~one suite + debug margin). */
  totalTestMsBeforeSteer: number;
  /** Shell timeouts on test commands without progress (incident had six). */
  shellTimeoutsBeforeSteer: number;
  /** Repeats of the same normalized test command without progress. */
  repeatCommandBeforeSteer: number;
  /** Stricter limits after a steer was already issued. */
  afterSteer: {
    longTestRuns: number;
    totalTestMs: number;
    shellTimeouts: number;
    repeatCommand: number;
  };
};

export const DEFAULT_TEST_LOOP_DETECTOR_POLICY: TestLoopDetectorPolicy = {
  longTestRunMs: 5 * 60 * 1000,
  longTestRunsBeforeSteer: 4,
  totalTestMsBeforeSteer: 45 * 60 * 1000,
  shellTimeoutsBeforeSteer: 2,
  repeatCommandBeforeSteer: 5,
  afterSteer: {
    longTestRuns: 2,
    totalTestMs: 20 * 60 * 1000,
    shellTimeouts: 1,
    repeatCommand: 3,
  },
};

export type TestLoopDetectorAction =
  { kind: "none" } | { kind: "steer"; diagnostic: string } | { kind: "fail"; diagnostic: string };

export type TestLoopDetectorState = {
  progressSha: string | null;
  longTestRuns: number;
  totalTestMs: number;
  shellTimeouts: number;
  commandRepeats: Map<string, number>;
  steerIssued: boolean;
  totalTestMsSinceSteer: number;
  longTestRunsSinceSteer: number;
  shellTimeoutsSinceSteer: number;
  lastCommand: string | null;
};

export function createTestLoopDetectorState(
  progressSha: string | null = null,
): TestLoopDetectorState {
  return {
    progressSha,
    longTestRuns: 0,
    totalTestMs: 0,
    shellTimeouts: 0,
    commandRepeats: new Map(),
    steerIssued: false,
    totalTestMsSinceSteer: 0,
    longTestRunsSinceSteer: 0,
    shellTimeoutsSinceSteer: 0,
    lastCommand: null,
  };
}

/** Normalize test shell commands for repeat detection (strip paths, collapse whitespace). */
export function normalizeTestShellCommand(command: string): string {
  return command
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\/[\w./-]+\//g, " ")
    .replace(/\b\d{2,}\b/g, "N")
    .slice(0, 500);
}

const TEST_CMD =
  /\b(playwright|pnpm\s+test:e2e|npm\s+run\s+e2e|npx\s+playwright|vitest.*e2e|cypress)\b/i;
const POLL_LOOP = /\b(sleep|while\s+true|tail\s+-f)\b/i;

export function isTestShellCommand(command: string): boolean {
  const c = command.trim();
  if (!c) return false;
  if (TEST_CMD.test(c)) return true;
  if (/\btest\b/i.test(c) && /\b(e2e|playwright|spec)\b/i.test(c)) return true;
  return false;
}

export function isHungTestPollLoop(command: string): boolean {
  return POLL_LOOP.test(command) && /\b(test|playwright|e2e|port|server)\b/i.test(command);
}

function shellOutcomeTimedOut(record: ShellCommandRecord): boolean {
  if (record.outcome === "timeout") return true;
  if (record.errorText && /timeout|timed out|deadline|exceeded.*limit/i.test(record.errorText)) {
    return true;
  }
  return false;
}

function resetCounters(state: TestLoopDetectorState, newSha: string): void {
  state.progressSha = newSha;
  state.longTestRuns = 0;
  state.totalTestMs = 0;
  state.shellTimeouts = 0;
  state.commandRepeats.clear();
  state.totalTestMsSinceSteer = 0;
  state.longTestRunsSinceSteer = 0;
  state.shellTimeoutsSinceSteer = 0;
}

export function noteCodeProgress(
  state: TestLoopDetectorState,
  headSha: string | null | undefined,
): void {
  const sha = headSha?.trim() || null;
  if (!sha) return;
  if (state.progressSha === null) {
    state.progressSha = sha;
    return;
  }
  if (sha !== state.progressSha) {
    resetCounters(state, sha);
  }
}

function thresholds(state: TestLoopDetectorState, policy: TestLoopDetectorPolicy) {
  if (!state.steerIssued) {
    return {
      longRuns: policy.longTestRunsBeforeSteer,
      totalMs: policy.totalTestMsBeforeSteer,
      timeouts: policy.shellTimeoutsBeforeSteer,
      repeat: policy.repeatCommandBeforeSteer,
      useSinceSteer: false,
    };
  }
  return {
    longRuns: policy.afterSteer.longTestRuns,
    totalMs: policy.afterSteer.totalTestMs,
    timeouts: policy.afterSteer.shellTimeouts,
    repeat: policy.afterSteer.repeatCommand,
    useSinceSteer: true,
  };
}

function formatDiagnostic(
  state: TestLoopDetectorState,
  reason: string,
  lastCommand: string | null,
): string {
  const sha = state.progressSha ?? "unknown";
  const totalMin = Math.round(state.totalTestMs / 60_000);
  const cmd = lastCommand ? truncateCmd(lastCommand) : "(none)";
  return `test-loop thrash: ${reason}; ${state.longTestRuns} long test runs totaling ~${totalMin} min with no code progress since ${sha.slice(0, 7)}; last command: ${cmd}`;
}

function truncateCmd(command: string, max = 160): string {
  const t = command.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

function evaluateThrash(
  state: TestLoopDetectorState,
  policy: TestLoopDetectorPolicy,
): TestLoopDetectorAction {
  const t = thresholds(state, policy);
  const longRuns = t.useSinceSteer ? state.longTestRunsSinceSteer : state.longTestRuns;
  const totalMs = t.useSinceSteer ? state.totalTestMsSinceSteer : state.totalTestMs;
  const timeouts = t.useSinceSteer ? state.shellTimeoutsSinceSteer : state.shellTimeouts;
  const maxRepeat = Math.max(0, ...state.commandRepeats.values());

  const hitLong = longRuns >= t.longRuns;
  const hitTotal = totalMs >= t.totalMs;
  const hitTimeout = timeouts >= t.timeouts;
  const hitRepeat = maxRepeat >= t.repeat;

  if (!hitLong && !hitTotal && !hitTimeout && !hitRepeat) {
    return { kind: "none" };
  }

  const parts: string[] = [];
  if (hitLong) parts.push(`${longRuns} long test runs`);
  if (hitTotal) parts.push(`~${Math.round(totalMs / 60_000)} min on test commands`);
  if (hitTimeout) parts.push(`${timeouts} shell timeouts on tests`);
  if (hitRepeat) parts.push(`${maxRepeat} repeats of the same test command`);
  const reason = parts.join(", ");

  const diagnostic = formatDiagnostic(state, reason, state.lastCommand);
  if (!state.steerIssued) {
    state.steerIssued = true;
    state.commandRepeats.clear();
    state.longTestRunsSinceSteer = 0;
    state.totalTestMsSinceSteer = 0;
    state.shellTimeoutsSinceSteer = 0;
    return { kind: "steer", diagnostic };
  }
  return { kind: "fail", diagnostic };
}

/**
 * Feed completed shell commands (from stream-json). Call {@link noteCodeProgress} when HEAD may
 * have changed (typically after each completion).
 */
export function onTestLoopShellCompleted(
  state: TestLoopDetectorState,
  record: ShellCommandRecord,
  policy: TestLoopDetectorPolicy = DEFAULT_TEST_LOOP_DETECTOR_POLICY,
): TestLoopDetectorAction {
  const command = record.command;
  if (!isTestShellCommand(command) && !isHungTestPollLoop(command)) {
    return { kind: "none" };
  }

  state.lastCommand = command;
  const norm = normalizeTestShellCommand(command);
  state.commandRepeats.set(norm, (state.commandRepeats.get(norm) ?? 0) + 1);

  state.totalTestMs += record.durationMs;
  state.totalTestMsSinceSteer += record.durationMs;

  if (record.durationMs >= policy.longTestRunMs) {
    state.longTestRuns += 1;
    state.longTestRunsSinceSteer += 1;
  }

  if (shellOutcomeTimedOut(record)) {
    state.shellTimeouts += 1;
    state.shellTimeoutsSinceSteer += 1;
  }

  return evaluateThrash(state, policy);
}
