import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { AgentRunner, type AgentDriverRunResult } from "./agent.js";
import type { RunnerConfig } from "./config.js";
import { JobControl } from "./job-control.js";
import { jobProcessEnv } from "./job-env.js";
import { jobGithubOwnerRepo, prepareJobGhIdentity, runJobLoop } from "./job-runner.js";
import { createJob } from "./store.js";
import { saveSettings } from "./settings.js";

const execFileAsync = promisify(execFile);

async function initGitRepo(dir: string, origin?: string): Promise<void> {
  await execFileAsync("git", ["-C", dir, "init", "-b", "main"]);
  await execFileAsync("git", ["-C", dir, "config", "user.email", "t@example.com"]);
  await execFileAsync("git", ["-C", dir, "config", "user.name", "t"]);
  await writeFile(path.join(dir, "README.md"), "# x\n", "utf8");
  await execFileAsync("git", ["-C", dir, "add", "README.md"]);
  await execFileAsync("git", ["-C", dir, "commit", "-m", "init"]);
  if (origin) await execFileAsync("git", ["-C", dir, "remote", "add", "origin", origin]);
}

class CapturingRunner extends AgentRunner {
  prompts: string[] = [];
  tokens: (string | undefined)[] = [];
  private calls = 0;

  override async run(opts: Parameters<AgentRunner["run"]>[0]): Promise<AgentDriverRunResult> {
    this.calls += 1;
    this.prompts.push(opts.prompt);
    this.tokens.push(jobProcessEnv().GH_TOKEN);
    this.emit("line", '{"type":"assistant","message":{}}');
    if (this.calls > 1) return { code: 0, output: "VERDICT: APPROVE\n" };
    return { code: 0, output: "built\n" };
  }

  override kill(): void {
    // no-op
  }
}

function testConfig(dataDir: string): RunnerConfig {
  return {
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
}

async function setup(origin?: string) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "lr-gh-id-"));
  const repo = await mkdtemp(path.join(os.tmpdir(), "lr-gh-id-repo-"));
  await initGitRepo(repo, origin);
  await writeFile(path.join(repo, "prompt.md"), "implement feature\n", "utf8");
  const config = testConfig(dataDir);
  await saveSettings(dataDir, {
    watchdog: { inactivityMs: 300_000, stageCapMs: 300_000, recoveryAttempts: 0 },
  });
  const job = await createJob(
    dataDir,
    {
      repoPath: repo,
      branch: "fix/274-gh",
      promptFile: path.join(repo, "prompt.md"),
      maxRounds: 1,
      dryRun: true,
    },
    { model: "composer-2.5", dryRun: true, config },
  );
  job.prUrl = "https://github.com/southline-tech/genuine-flutter/pull/34";
  job.prNumber = 34;
  job.worktreePath = repo;
  return { config, job, repo };
}

describe("runJobLoop per-job gh identity (#274)", () => {
  it("fails fast before the build stage when no gh account can access the repo", async () => {
    const { config, job } = await setup();
    const runner = new CapturingRunner();
    await runJobLoop(config, job, JobControl.fromPersisted(job), {
      agentRunner: runner,
      ghIdentity: async () => ({
        kind: "failed",
        error: "GitHub access check failed for southline-tech/genuine-flutter: tried radiancelux",
      }),
    });
    assert.equal(job.stage, "failed");
    assert.match(job.error ?? "", /GitHub access check failed .*radiancelux/);
    assert.equal(runner.prompts.length, 0, "no agent stage may start");
  });

  it("runs agents with the job token, the no-switch rule, and the restore backstop", async () => {
    const { config, job } = await setup();
    const runner = new CapturingRunner();
    let afterStage = 0;
    let finished = 0;
    await runJobLoop(config, job, JobControl.fromPersisted(job), {
      agentRunner: runner,
      ghIdentity: async () => ({
        kind: "ok",
        ctx: {
          env: { GH_TOKEN: "job-token" },
          ghAccount: "ccc-radiancelux",
          afterAgentStage: async () => {
            afterStage += 1;
          },
        },
        finish: async () => {
          finished += 1;
        },
      }),
    });
    assert.equal(job.stage, "approved");
    assert.ok(runner.prompts.length >= 2);
    assert.ok(runner.tokens.every((t) => t === "job-token"));
    assert.ok(runner.prompts.every((p) => /Never run `gh auth switch`/.test(p)));
    assert.equal(afterStage, runner.prompts.length, "global account checked after every stage");
    assert.equal(finished, 1);
    assert.equal(process.env.GH_TOKEN === "job-token", false, "process.env untouched");
  });

  it("leaves prompts unchanged when no gh identity applies", async () => {
    const { config, job } = await setup();
    const runner = new CapturingRunner();
    await runJobLoop(config, job, JobControl.fromPersisted(job), {
      agentRunner: runner,
      ghIdentity: async () => ({ kind: "none" }),
    });
    assert.equal(job.stage, "approved");
    assert.ok(runner.prompts.every((p) => !p.includes("GitHub account (runner rule)")));
  });

  it("skips identity for dry runs and resolves owner/repo from origin", async () => {
    const { config, job } = await setup("git@github.com:southline-tech/genuine-flutter.git");
    assert.deepEqual(await prepareJobGhIdentity(config, job), {
      kind: "none",
      reason: "dry run",
    });
    assert.equal(await jobGithubOwnerRepo(job), "southline-tech/genuine-flutter");
    const local = await setup("/tmp/not-github.git");
    local.job.prUrl = null;
    assert.equal(await jobGithubOwnerRepo(local.job), null);
  });
});
