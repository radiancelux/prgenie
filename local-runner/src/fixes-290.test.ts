/** Fixes for the #286 retest findings (#290). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { descendantPids, reapAgentTree, AGENT_RUN_ID_ENV } from "./agent-proc-tree.js";
import { shouldPollCi } from "./ci.js";
import {
  ciStatusStaleForPushedHead,
  markCiPendingForPushedHead,
  pollIsBehindPushedHead,
} from "./ci-head.js";
import { CiWatcher } from "./ci-watcher.js";
import { decideDraftReadyPromotion } from "./draft-pr.js";
import { cursorAgentDriver } from "./drivers/built-in.js";
import { RunnerEngine } from "./engine.js";
import { makeJob, notifyTestConfig, tempDataDir } from "./notify-test-fixtures.js";
import { runPrePushCiGate } from "./pre-push-ci-gate.js";
import { autoFormatAndCommit } from "./scoped-ci/run.js";
import type { CiCheckSelection } from "./scoped-ci/types.js";
import { loadJob, saveJob } from "./store.js";
import { formatPrePushCiEvidence } from "./scoped-ci/evidence.js";

const exec = promisify(execFile);

async function repoWithJobCommit(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lr-290-fmt-"));
  const g = (...a: string[]) => exec("git", ["-C", dir, ...a]);
  await g("init", "-q", "-b", "main");
  await writeFile(path.join(dir, "README.md"), "# base\n");
  await g("-c", "user.name=Base", "-c", "user.email=base@example.com", "add", "-A");
  await g("-c", "user.name=Base", "-c", "user.email=base@example.com", "commit", "-qm", "base");
  await g("branch", "base");
  await writeFile(path.join(dir, "doc.md"), "# Doc\n\nno trailing newline");
  await writeFile(path.join(dir, "other.md"), "untouched\n");
  await g("add", "-A");
  await g("-c", "user.name=Job Agent", "-c", "user.email=job@example.com", "commit", "-qm", "feat");
  return dir;
}

function fmtSelection(files: string[]): CiCheckSelection {
  return {
    checks: ["format:check"],
    changedPaths: files,
    mapping: [{ check: "format:check", reason: files.join(", ") }],
    reason: ["test"],
    skipped: false,
  } as unknown as CiCheckSelection;
}

const appendNewline = async (cwd: string, files: string[]) => {
  for (const f of files) {
    const p = path.join(cwd, f);
    const t = await readFile(p, "utf8");
    if (!t.endsWith("\n")) await writeFile(p, `${t}\n`);
  }
  return { code: 0 };
};

describe("#290 (a): pre-push format autofix commits the fix", () => {
  it("commits only the reformatted files, as a separate commit by the job's author", async () => {
    const dir = await repoWithJobCommit();
    await writeFile(path.join(dir, "scratch.txt"), "unrelated dirty file\n");
    const fix = await autoFormatAndCommit(dir, fmtSelection(["doc.md"]), "base", {
      write: appendNewline,
    });
    assert.equal(fix.kind, "committed");
    const log = await exec("git", ["-C", dir, "log", "-2", "--format=%s|%an|%ae"]);
    assert.deepEqual(log.stdout.trim().split("\n"), [
      "style: apply prettier formatting (runner pre-push gate)|Job Agent|job@example.com",
      "feat|Job Agent|job@example.com",
    ]);
    const files = await exec("git", ["-C", dir, "show", "--name-only", "--format=", "HEAD"]);
    assert.equal(files.stdout.trim(), "doc.md");
    const status = await exec("git", ["-C", dir, "status", "--porcelain"]);
    assert.equal(status.stdout.trim(), "?? scratch.txt", "unrelated work left alone");
    assert.equal(fix.kind === "committed" && fix.sha.length, 40);
  });

  it("refuses to sweep uncommitted edits into a style commit, and says why", async () => {
    const dir = await repoWithJobCommit();
    await writeFile(path.join(dir, "doc.md"), "# Doc\n\nuncommitted agent edit");
    const fix = await autoFormatAndCommit(dir, fmtSelection(["doc.md"]), "base", {
      write: appendNewline,
    });
    assert.equal(fix.kind, "failed");
    assert.match(fix.kind === "failed" ? fix.note : "", /uncommitted changes in doc\.md/);
    const log = await exec("git", ["-C", dir, "log", "-1", "--format=%s"]);
    assert.equal(log.stdout.trim(), "feat", "no commit made");
  });

  it("the gate passes on with the formatting commit, or names it when the re-check still fails", async () => {
    const dataDir = await tempDataDir();
    const job = await makeJob(dataDir, "g-1", "building", { dryRun: false });
    const dir = await repoWithJobCommit();
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        scripts: { "format:check": "prettier --check ." },
        devDependencies: { prettier: "3" },
      }),
    );
    const base = {
      cwd: dir,
      baseRef: "base",
      job,
      settings: {} as never,
      installDeps: async () => ({ code: 0, stdout: "", stderr: "" }),
    };
    const ok = await runPrePushCiGate({
      ...base,
      runChecks: async () => [
        {
          name: "format:check",
          command: "pnpm format:check",
          scope: "doc.md",
          exitCode: 0,
          excerpt: "auto-fixed formatting in doc.md and committed abc1234",
          passed: true,
          autoFixed: true,
          formatCommit: "abc1234def",
        },
      ],
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.formatCommit, "abc1234def");
    assert.match(ok.evidenceText, /auto-fixed format, committed abc1234/);
    const bad = await runPrePushCiGate({
      ...base,
      runChecks: async () => [
        {
          name: "format:check",
          command: "pnpm format:check",
          scope: "doc.md",
          exitCode: 1,
          excerpt: "…but the re-check still failed",
          passed: false,
          autoFixed: true,
          formatCommit: "abc1234def",
        },
      ],
    });
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /still failing after the runner's formatting commit abc1234/);
    assert.match(
      formatPrePushCiEvidence(bad.results),
      /format:check: exit 1 \(fail \(auto-fixed format, committed abc1234\)\)/,
    );
  });
});

describe("#290 (b): CI status is keyed by head SHA", () => {
  it("a push replaces the old head's status with pending for the new head", async () => {
    const dataDir = await tempDataDir();
    const job = await makeJob(dataDir, "ci-a", "fixing", {
      prNumber: 5,
      prUrl: "https://github.com/o/r/pull/5",
      ciStatus: {
        status: "failure",
        checkedAt: "2026-01-01T00:00:00Z",
        source: "github",
        headSha: "old",
      },
    });
    assert.equal(shouldPollCi(job), false, "final status on an active stage is not re-polled");
    assert.equal(markCiPendingForPushedHead(job, "new1234567", "2026-01-01T00:05:00Z"), true);
    assert.equal(job.ciStatus?.status, "pending");
    assert.equal(job.ciStatus?.headSha, "new1234567");
    assert.match(job.ciStatus?.summary ?? "", /waiting for CI on new1234/);
    assert.equal(shouldPollCi(job), true, "polled on the next tick");
    assert.equal(markCiPendingForPushedHead(job, "new1234567"), false, "idempotent");
  });

  it("a settled approved job whose recorded status is for an older head polls immediately", async () => {
    const dataDir = await tempDataDir();
    const now = Date.now();
    const job = await makeJob(dataDir, "ci-b", "approved", {
      prNumber: 5,
      prUrl: "https://github.com/o/r/pull/5",
      pushedHeadSha: "new",
      pushedAt: new Date(now).toISOString(),
      ciStatus: {
        status: "failure",
        checkedAt: new Date(now).toISOString(),
        source: "github",
        headSha: "old",
      },
    });
    assert.equal(ciStatusStaleForPushedHead(job), true);
    assert.equal(shouldPollCi(job, now), true);
  });

  it("a poll that still reports the older PR head does not overwrite pending for the pushed head", async () => {
    const dataDir = await tempDataDir();
    const config = notifyTestConfig(dataDir);
    const job = await makeJob(dataDir, "ci-c", "reviewing", {
      dryRun: true,
      prNumber: 5,
      prUrl: "https://github.com/o/r/pull/5",
    });
    markCiPendingForPushedHead(job, "new");
    await saveJob(dataDir, job);
    let headOnGithub = "old";
    const engine = new RunnerEngine(config, {
      watchCi: false,
      notify: false,
      ownerlessSweep: false,
    });
    const watcher = new CiWatcher(config, engine, {
      fetchPrCiStatus: async () =>
        ({ status: "failure", summary: "x", source: "github", headSha: headOnGithub }) as never,
      syncDraftReadyForJob: async (j) => ({ job: j, changed: false }),
      cleanupWorktree: async () => {},
    });
    await watcher.refreshJobById(job.id);
    assert.equal((await loadJob(dataDir, job.id))?.ciStatus?.status, "pending");
    headOnGithub = "new";
    await watcher.refreshJobById(job.id);
    const after = await loadJob(dataDir, job.id);
    assert.equal(after?.ciStatus?.status, "failure");
    assert.equal(after?.ciStatus?.headSha, "new");
    assert.equal(
      pollIsBehindPushedHead(
        { pushedHeadSha: "new", pushedAt: "2000-01-01T00:00:00Z" },
        { headSha: "old" },
      ),
      false,
      "bounded: an old push no longer masks GitHub's head",
    );
  });

  it("draft→ready waits until CI reports on the approved head", () => {
    const state = {
      stage: "approved" as const,
      lastVerdict: "APPROVE" as const,
      ciStatus: { status: "success" as const, checkedAt: "", source: "github" as const },
      approveHeadSha: "abc",
      currentHeadSha: "abc",
      isDraft: true,
      readyPromotedAt: null,
    };
    assert.equal(decideDraftReadyPromotion({ ...state, ciHeadSha: "older" }).action, "none");
    assert.equal(decideDraftReadyPromotion({ ...state, ciHeadSha: "abc" }).action, "promote");
    assert.equal(decideDraftReadyPromotion(state).action, "promote", "unknown head: old behavior");
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
}

describe("#290 (c): agent stages leave no processes behind", () => {
  const linux = process.platform === "linux";

  it(
    "kills the agent's leftover tree (group, setsid escapee, env-cleared child) but not unrelated processes",
    { skip: !linux && "Linux /proc scan" },
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "lr-290-tree-"));
      const pids = path.join(dir, "pids");
      const agent = path.join(dir, "fake-agent.sh");
      await writeFile(
        agent,
        [
          "#!/bin/sh",
          "sleep 300 >/dev/null 2>&1 </dev/null &",
          'echo "$!" >> "$PIDS"',
          "setsid sleep 301 >/dev/null 2>&1 </dev/null &",
          "sleep 0.2",
          "pgrep -n -f 'sleep 301' >> \"$PIDS\"",
          "env -i /bin/sleep 302 >/dev/null 2>&1 </dev/null &",
          'echo "$!" >> "$PIDS"',
          'echo \'{"type":"result","subtype":"success","result":"ok"}\'',
          "exit 0",
        ].join("\n"),
        { mode: 0o755 },
      );
      const unrelated = spawn("sleep", ["303"], { stdio: "ignore", detached: true });
      const prev = process.env.PIDS;
      process.env.PIDS = pids;
      const logs: string[] = [];
      try {
        const { result } = await cursorAgentDriver.start(
          {
            cwd: dir,
            prompt: "x",
            model: "m",
            logPath: path.join(dir, "log"),
            outputFormat: "stream-json",
            driver: { id: "fake", kind: "custom", binary: agent },
          },
          { onLine: () => undefined, appendLog: async (t) => void logs.push(t) },
        );
        const res = await result;
        assert.equal(res.code, 0);
        const left = (await readFile(pids, "utf8")).trim().split("\n").map(Number);
        assert.equal(left.length, 3);
        for (const pid of left) {
          assert.ok(await waitFor(() => !isAlive(pid)), `leftover ${pid} was stopped`);
        }
        assert.ok(isAlive(unrelated.pid!), "an unrelated process survives");
        assert.match(logs.join(""), /stopped \d+ leftover agent process\(es\)/);
      } finally {
        if (prev === undefined) delete process.env.PIDS;
        else process.env.PIDS = prev;
        unrelated.kill("SIGKILL");
      }
    },
  );

  it("does nothing when the stage left nothing behind", async () => {
    const n = await reapAgentTree(
      999_999_999,
      { runId: "none", startedAtMs: Date.now(), detached: true },
      { findByRunId: () => [] },
    );
    assert.equal(n, 0);
  });

  it("Windows: tree-kills only descendants started after the stage, never a reused pid", async () => {
    const started = 10_000;
    const procs = [
      { pid: 100, ppid: 1, startedAtMs: started },
      { pid: 101, ppid: 100, startedAtMs: started + 5 },
      { pid: 102, ppid: 101, startedAtMs: started + 9 },
      { pid: 103, ppid: 100, startedAtMs: 1 },
      { pid: 200, ppid: 1, startedAtMs: started + 1 },
    ];
    assert.deepEqual(descendantPids(100, procs, started), [101, 102]);
    const killed: number[] = [];
    const n = await reapAgentTree(
      100,
      { runId: "w", startedAtMs: started, detached: false },
      { platform: "win32", windowsProcs: () => procs, windowsKill: (p) => void killed.push(p) },
    );
    assert.equal(n, 3);
    assert.deepEqual(killed, [100, 101, 102]);
  });

  it("marks agent processes with a per-run id", () => {
    assert.equal(AGENT_RUN_ID_ENV, "PRGENIE_AGENT_RUN_ID");
  });
});
