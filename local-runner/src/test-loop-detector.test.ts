import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ShellCommandRecord } from "./stream-json-log.js";
import {
  createTestLoopDetectorState,
  DEFAULT_TEST_LOOP_DETECTOR_POLICY,
  noteCodeProgress,
  onTestLoopShellCompleted,
  type TestLoopDetectorAction,
  type TestLoopDetectorPolicy,
} from "./test-loop-detector.js";

const SHA = "a".repeat(40);
const policy: TestLoopDetectorPolicy = {
  ...DEFAULT_TEST_LOOP_DETECTOR_POLICY,
  longTestRunMs: 5 * 60 * 1000,
  longTestRunsBeforeSteer: 3,
  totalTestMsBeforeSteer: 20 * 60 * 1000,
  shellTimeoutsBeforeSteer: 2,
  repeatCommandBeforeSteer: 4,
  afterSteer: {
    longTestRuns: 1,
    totalTestMs: 5 * 60 * 1000,
    shellTimeouts: 1,
    repeatCommand: 2,
  },
};

function testRun(
  command: string,
  durationMs: number,
  outcome: ShellCommandRecord["outcome"] = "success",
  errorText: string | null = null,
  atMs = 0,
): ShellCommandRecord {
  return {
    command,
    startedAtMs: atMs,
    endedAtMs: atMs + durationMs,
    durationMs,
    outcome,
    errorText,
  };
}

describe("test-loop detector (#306)", () => {
  it("steers on incident-like sequences (many long E2E runs, no progress)", () => {
    const state = createTestLoopDetectorState(SHA);
    const cmd = "pnpm test:e2e --workers=1";
    let action: TestLoopDetectorAction = { kind: "none" };
    for (let i = 0; i < 2; i++) {
      action = onTestLoopShellCompleted(
        state,
        testRun(cmd, 8 * 60 * 1000, "timeout", "command timed out", i * 1e6),
        policy,
      );
    }
    assert.equal(action.kind, "steer");
    assert.match(action.diagnostic, /test-loop thrash/);
    assert.match(action.diagnostic, /long test runs/);
  });

  it("does not trigger on a single full-suite run or one long build", () => {
    const state = createTestLoopDetectorState(SHA);
    const suite = onTestLoopShellCompleted(
      state,
      testRun("pnpm test:e2e", 35 * 60 * 1000),
      DEFAULT_TEST_LOOP_DETECTOR_POLICY,
    );
    assert.equal(suite.kind, "none");
    const build = onTestLoopShellCompleted(
      state,
      testRun("pnpm build", 30 * 60 * 1000),
      DEFAULT_TEST_LOOP_DETECTOR_POLICY,
    );
    assert.equal(build.kind, "none");
  });

  it("resets counters when HEAD progresses", () => {
    const state = createTestLoopDetectorState(SHA);
    onTestLoopShellCompleted(state, testRun("pnpm test:e2e", 8 * 60 * 1000), policy);
    onTestLoopShellCompleted(state, testRun("pnpm test:e2e", 8 * 60 * 1000), policy);
    noteCodeProgress(state, "b".repeat(40));
    const after = onTestLoopShellCompleted(state, testRun("pnpm test:e2e", 8 * 60 * 1000), policy);
    assert.equal(after.kind, "none");
    assert.equal(state.longTestRuns, 1);
  });

  it("fails fast after steer when thrash continues", () => {
    const state = createTestLoopDetectorState(SHA);
    const cmd = "npx playwright test foo.spec.ts";
    const first = onTestLoopShellCompleted(state, testRun(cmd, 8 * 60 * 1000), policy);
    onTestLoopShellCompleted(state, testRun(cmd, 8 * 60 * 1000), policy);
    const steer = onTestLoopShellCompleted(state, testRun(cmd, 8 * 60 * 1000), policy);
    assert.equal(steer.kind, "steer");
    assert.equal(first.kind, "none");
    const fail = onTestLoopShellCompleted(state, testRun(cmd, 8 * 60 * 1000), policy);
    assert.equal(fail.kind, "fail");
    assert.match(fail.diagnostic, /last command:/);
    assert.match(fail.diagnostic, new RegExp(SHA.slice(0, 7)));
  });

  it("allows repeated runs separated by commits", () => {
    const state = createTestLoopDetectorState(SHA);
    const shortRun = 4 * 60 * 1000;
    onTestLoopShellCompleted(
      state,
      testRun("pnpm test:e2e --grep flaky", shortRun),
      DEFAULT_TEST_LOOP_DETECTOR_POLICY,
    );
    noteCodeProgress(state, "c".repeat(40));
    onTestLoopShellCompleted(
      state,
      testRun("pnpm test:e2e --grep flaky", shortRun),
      DEFAULT_TEST_LOOP_DETECTOR_POLICY,
    );
    onTestLoopShellCompleted(
      state,
      testRun("pnpm test:e2e", shortRun),
      DEFAULT_TEST_LOOP_DETECTOR_POLICY,
    );
    const last = onTestLoopShellCompleted(
      state,
      testRun("pnpm test:e2e", shortRun),
      DEFAULT_TEST_LOOP_DETECTOR_POLICY,
    );
    assert.equal(last.kind, "none");
  });
});
