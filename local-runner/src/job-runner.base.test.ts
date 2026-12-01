import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { AgentRunner, type AgentDriverRunResult, type AgentRunOptions } from "./agent.js";
import type { RunnerConfig } from "./config.js";
import { JobControl } from "./job-control.js";
import { runJobLoop } from "./job-runner.js";
import type { syncJobBase } from "./pr-base.js";
import { STUB_PROVE_EVIDENCE_OUTPUT } from "./prove-it-works.js";
import { createJob } from "./store.js";
import { saveSettings } from "./settings.js";

const exec = promisify(execFile);

class PromptRecorder extends AgentRunner {
  prompts: string[] = [];
  override async run(opts: AgentRunOptions): Promise<AgentDriverRunResult> {
    this.prompts.push(opts.prompt);
    this.emit("line", '{"type":"assistant","message":{}}');
    if (opts.prompt.includes("You are the reviewer")) {
      const reviews = this.prompts.filter((p) => p.includes("You are the reviewer")).length;
      return {
        code: 0,
        output: reviews === 1 ? "fix it\nVERDICT: CHANGES\n" : "VERDICT: APPROVE\n",
      };
    }
    return { code: 0, output: STUB_PROVE_EVIDENCE_OUTPUT };
  }
  override kill(): void {}
}

describe("runJobLoop uses the PR base branch each round (#279)", () => {
  it("pins review/fix prompts to the PR base and follows a mid-job retarget", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "lr-base-"));
    const repo = await mkdtemp(path.join(os.tmpdir(), "lr-base-repo-"));
    await exec("git", ["-C", repo, "init", "-q", "-b", "main"]);
    await exec("git", ["-C", repo, "config", "user.email", "t@example.com"]);
    await exec("git", ["-C", repo, "config", "user.name", "t"]);
    await writeFile(path.join(repo, "prompt.md"), "implement\n", "utf8");
    await exec("git", ["-C", repo, "add", "prompt.md"]);
    await exec("git", ["-C", repo, "commit", "-q", "-m", "init"]);
    const config: RunnerConfig = {
      host: "127.0.0.1",
      port: 0,
      token: "t",
      dataDir,
      notifyEmail: null,
      resendApiKey: null,
      defaultModel: "composer-2.5",
      dryRun: true,
      defaultCodeRepoPath: null,
    };
    await saveSettings(dataDir, {
      watchdog: { inactivityMs: 300_000, stageCapMs: 300_000, recoveryAttempts: 0 },
    });
    const job = await createJob(
      dataDir,
      {
        repoPath: repo,
        branch: "feat/x",
        promptFile: path.join(repo, "prompt.md"),
        maxRounds: 2,
        dryRun: true,
      },
      { model: "composer-2.5", dryRun: true, config },
    );
    job.prUrl = "https://github.com/acme/app/pull/9";
    job.prNumber = 9;
    job.worktreePath = repo;

    // Sync order: review 1, fix, review 2. GitHub retargets the PR to release before review 2.
    const bases = ["develop", "develop", "release"];
    let calls = 0;
    const fakeSync: typeof syncJobBase = async (j) => {
      const branch = bases[Math.min(calls++, bases.length - 1)]!;
      const previous = j.prBaseRefName && j.prBaseRefName !== branch ? j.prBaseRefName : null;
      j.prBaseRefName = branch;
      j.baseRef = `origin/${branch}`;
      if (j.effectiveSnapshot) j.effectiveSnapshot.baseRef = j.baseRef;
      return { branch, ref: j.baseRef, source: "pr", previous, fetched: true };
    };

    const runner = new PromptRecorder();
    const lines: string[] = [];
    await runJobLoop(config, job, JobControl.fromPersisted(job), {
      agentRunner: runner,
      syncJobBase: fakeSync,
      onEvent: (_id, ev) => {
        if (ev.type === "log") lines.push(ev.line);
      },
    });

    assert.equal(job.stage, "approved", job.error ?? "");
    const reviews = runner.prompts.filter((p) => p.includes("You are the reviewer"));
    const fixes = runner.prompts.filter((p) => p.includes("You are the fixer"));
    assert.equal(reviews.length, 2);
    assert.equal(fixes.length, 1);
    assert.match(reviews[0]!, /git diff origin\/develop\.\.\.HEAD/);
    assert.doesNotMatch(reviews[0]!, /origin\/main\.\.\./);
    assert.match(fixes[0]!, /git merge origin\/develop/);
    assert.match(reviews[1]!, /git diff origin\/release\.\.\.HEAD/);
    assert.equal(job.prBaseRefName, "release");
    assert.equal(job.baseRef, "origin/release");
    assert.ok(
      lines.some((l) => /PR base changed develop → release/.test(l)),
      lines.join("\n"),
    );
  });
});
