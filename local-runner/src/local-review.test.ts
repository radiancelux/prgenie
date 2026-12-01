import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  capFeedback,
  findRealGh,
  ghGuardEnv,
  ghGuardScript,
  isGhWriteCommand,
  localFixSection,
  localizeReviewPrompt,
  localizeWorkPrompt,
  LOCAL_REVIEW_SUPPLEMENT,
  LOCAL_WORK_SUPPLEMENT,
  notifyLocalReview,
  reviewOutputFor,
} from "./local-review.js";
import { DEFAULT_FIX_PROMPT, DEFAULT_IMPLEMENT_PROMPT, DEFAULT_REVIEW_PROMPT } from "./prompts.js";
import { CODE_ARCHITECT_PLAN_SECTION } from "./architect-plan.js";
import { CODE_PROVE_IT_WORKS_SECTION } from "./prove-it-works.js";
import { DOCS_REVIEW_PROMPT } from "./docs-prompts.js";
import { INTERROGATE_PRIMARY_REVIEW_SUPPLEMENT } from "./interrogate-review.js";
import { normalizeStartJobArgs, parseSettingsPatch } from "./settings-validation.js";
import { loadSettings, saveSettings } from "./settings.js";
import { AgentRunner, type AgentDriverRunResult } from "./agent.js";
import { JobControl } from "./job-control.js";
import { jobProcessEnv } from "./job-env.js";
import { runJobLoop } from "./job-runner.js";
import { buildJobNotifyPayload, notifyEventForJob } from "./notify-outbox.js";
import { createJob } from "./store.js";
import { fileFollowUps } from "./scoped-review.js";
import { makeJob, notifyTestConfig, tempDataDir } from "./notify-test-fixtures.js";

const execFileAsync = promisify(execFile);

const CASES: Array<[string[], boolean]> = [
  [["pr", "comment", "7", "--body", "x"], true],
  [["pr", "review", "7", "--approve"], true],
  [["-R", "o/r", "pr", "comment", "7"], true],
  [["issue", "create", "--title", "t"], true],
  [["issue", "comment", "3", "-b", "x"], true],
  [["label", "create", "bug"], true],
  [["api", "-X", "POST", "repos/o/r/issues/7/comments", "-f", "body=x"], true],
  [["api", "--method=PATCH", "repos/o/r/pulls/7"], true],
  [["api", "repos/o/r/issues/7/comments", "-f", "body=x"], true],
  [["api", "graphql", "-f", "query=mutation{}"], true],
  [["pr", "create", "--draft", "--title", "t"], false],
  [["pr", "view", "7", "--json", "files"], false],
  [["pr", "diff", "7"], false],
  [["pr", "checks", "7"], false],
  [["issue", "view", "3"], false],
  [["api", "repos/o/r/pulls/7/files"], false],
  [["api", "-X", "GET", "repos/o/r/pulls", "-f", "state=open"], false],
  [["auth", "status"], false],
];

describe("local review gh guard", () => {
  it("classifies write vs read gh commands", () => {
    for (const [argv, write] of CASES) {
      assert.equal(isGhWriteCommand(argv), write, argv.join(" "));
    }
  });

  it("the shim refuses writes and passes reads to the real gh (same cases)", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX only");
    const dir = await mkdtemp(path.join(os.tmpdir(), "lr-ghguard-"));
    const fakeGh = path.join(dir, "real-gh");
    await writeFile(fakeGh, '#!/bin/sh\necho "REAL $*"\n');
    await chmod(fakeGh, 0o755);
    const shim = path.join(dir, "gh");
    await writeFile(shim, ghGuardScript(fakeGh));
    await chmod(shim, 0o755);
    for (const [argv, write] of CASES) {
      const res = await execFileAsync(shim, argv).then(
        (r) => ({ code: 0, out: r.stdout, err: r.stderr }),
        (e: { code: number; stdout: string; stderr: string }) => ({
          code: e.code,
          out: e.stdout,
          err: e.stderr,
        }),
      );
      if (write) {
        assert.equal(res.code, 1, argv.join(" "));
        assert.match(res.err, /blocked in local review mode/);
        assert.doesNotMatch(res.out, /REAL/);
      } else {
        assert.equal(res.code, 0, argv.join(" "));
        assert.equal(res.out.trim(), `REAL ${argv.join(" ")}`);
      }
    }
  });

  it("ghGuardEnv puts the shim first on PATH (and skips when gh is missing)", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX only");
    const dataDir = await tempDataDir();
    const bin = await mkdtemp(path.join(os.tmpdir(), "lr-ghbin-"));
    assert.equal(await ghGuardEnv(dataDir, bin), null);
    await writeFile(path.join(bin, "gh"), "#!/bin/sh\necho real\n");
    await chmod(path.join(bin, "gh"), 0o755);
    const env = await ghGuardEnv(dataDir, bin);
    assert.ok(env);
    assert.equal(env.PATH.split(path.delimiter)[0], path.join(dataDir, "gh-guard"));
    assert.equal(env.PRGENIE_LOCAL_REVIEW, "1");
    // Running twice does not pick the shim itself as the real gh.
    const again = await ghGuardEnv(dataDir, env.PATH);
    assert.ok(again);
    const { stdout } = await execFileAsync(path.join(dataDir, "gh-guard", "gh"), ["auth"]);
    assert.equal(stdout.trim(), "real");
  });
});

describe("local review prompts + state", () => {
  it("rewrites the built-in posting instructions and adds the local rules", () => {
    for (const base of [DEFAULT_REVIEW_PROMPT, DOCS_REVIEW_PROMPT]) {
      const p = localizeReviewPrompt(base + INTERROGATE_PRIMARY_REVIEW_SUPPLEMENT);
      assert.doesNotMatch(p, /Post exactly ONE GitHub issue comment/);
      assert.doesNotMatch(p, /Your single PR comment/);
      assert.doesNotMatch(p, /post exactly one combined PR comment/);
      assert.ok(p.endsWith(LOCAL_REVIEW_SUPPLEMENT));
    }
    // Custom prompts keep their text but still get the override.
    const custom = localizeReviewPrompt("Review it and run gh pr comment with your verdict.");
    assert.match(custom, /This overrides any instruction above to post a comment/);
  });

  it("rewrites fix/implement evidence-on-PR instructions and forbids comments", () => {
    for (const base of [DEFAULT_FIX_PROMPT, DEFAULT_IMPLEMENT_PROMPT]) {
      const p = localizeWorkPrompt(base);
      assert.doesNotMatch(p, /add the same evidence to the PR body or a PR comment/);
      assert.match(p, /Put that evidence only in your final message/);
      assert.match(p, /do NOT write anything to GitHub except commits/);
      assert.ok(p.includes(LOCAL_WORK_SUPPLEMENT.trim()));
    }
    const plan = localizeWorkPrompt(
      CODE_ARCHITECT_PLAN_SECTION + "\n" + CODE_PROVE_IT_WORKS_SECTION,
    );
    assert.doesNotMatch(plan, /paste the same section into the PR body/);
    assert.match(plan, /Put that section only in your final message/);
    const custom = localizeWorkPrompt("After the fix, run gh pr comment with a summary.");
    assert.match(
      custom,
      /This overrides any instruction above to add evidence or a summary to the PR body or a PR comment/,
    );
    assert.equal(
      localizeWorkPrompt(localizeWorkPrompt(DEFAULT_FIX_PROMPT)),
      localizeWorkPrompt(DEFAULT_FIX_PROMPT),
    );
  });

  it("caps feedback from the end (the verdict line survives) and redacts", () => {
    const long = "x".repeat(30_000) + "\nVERDICT: CHANGES";
    const c = capFeedback(long);
    assert.ok(c.length <= 20_003);
    assert.match(c, /VERDICT: CHANGES$/);
  });

  it("job option wins over the settings default", async () => {
    const job = await makeJob(await tempDataDir(), "ro", "reviewing");
    assert.equal(reviewOutputFor(job, {}), "pr");
    assert.equal(reviewOutputFor(job, { reviewOutput: "local" }), "local");
    job.input.reviewOutput = "pr";
    assert.equal(reviewOutputFor(job, { reviewOutput: "local" }), "pr");
  });

  it("validates start_job / settings", async () => {
    assert.equal(
      normalizeStartJobArgs({ branch: "b", dryRun: true, reviewOutput: "local" }).reviewOutput,
      "local",
    );
    assert.throws(
      () =>
        normalizeStartJobArgs({
          branch: "b",
          dryRun: true,
          reviewOutput: "local",
          followUpTarget: "issue",
        }),
      /local review keeps follow-ups local/,
    );
    assert.throws(() => normalizeStartJobArgs({ branch: "b", dryRun: true, reviewOutput: "x" }));
    const dataDir = await tempDataDir();
    assert.equal((await loadSettings(dataDir)).reviewOutput, "pr");
    await saveSettings(dataDir, parseSettingsPatch({ reviewOutput: "local" }));
    assert.equal((await loadSettings(dataDir)).reviewOutput, "local");
    assert.throws(() => parseSettingsPatch({ reviewOutput: "github" }), /reviewOutput/);
  });

  it("scoped follow-ups stay local: no issue, no comment", async () => {
    const job = await makeJob(await tempDataDir(), "sf", "reviewing");
    let calls = 0;
    const out = await fileFollowUps(job, 1, [{ title: "Old bug elsewhere" }], "local", true, {
      createIssue: async () => {
        calls += 1;
        return { ok: true, url: "u" };
      },
      postComment: async () => {
        calls += 1;
        return true;
      },
      log: () => undefined,
    });
    assert.equal(calls, 0);
    assert.equal(out[0].filedAs, "local");
    assert.equal(job.followUps!.length, 1);
  });

  it("notify payloads carry the latest local feedback", async () => {
    const dataDir = await tempDataDir();
    const job = await makeJob(dataDir, "nl", "changes_remaining", {
      prUrl: "https://github.com/example/repo/pull/7",
      roundHistory: [
        {
          round: 3,
          verdict: "CHANGES",
          at: "",
          findings: ["a"],
          filesChanged: [],
          headSha: null,
          feedback: "### Risks\n- a\nVERDICT: CHANGES",
        },
      ],
    });
    const p = buildJobNotifyPayload(notifyTestConfig(dataDir), job, notifyEventForJob(job)!);
    assert.deepEqual(p.localReview, {
      round: 3,
      verdict: "CHANGES",
      feedback: "### Risks\n- a\nVERDICT: CHANGES",
      truncated: false,
    });
    assert.equal(notifyLocalReview({ ...job, roundHistory: [] }), null);
    assert.match(localFixSection(job), /round 3, local review mode/);
  });
});

const REVIEW_TEXT =
  "### What changed\nstuff\n### Risks\n- parser drops last line\nVERDICT: CHANGES";
const EVIDENCE =
  "\n\nPROVE: EVIDENCE\n$ pnpm test\n# pass 12\n# fail 0\nall tests passed in worktree\n";

/** Dry-run agent that records each prompt and the PATH it was spawned with. */
class RecordingRunner extends AgentRunner {
  prompts: string[] = [];
  paths: string[] = [];
  override async run(opts: Parameters<AgentRunner["run"]>[0]): Promise<AgentDriverRunResult> {
    this.prompts.push(opts.prompt);
    this.paths.push(jobProcessEnv().PATH ?? "");
    this.emit("line", '{"type":"assistant","message":{}}');
    const isReview = /You are the reviewer/.test(opts.prompt);
    const output = isReview
      ? `${JSON.stringify({ type: "result", result: REVIEW_TEXT })}\n`
      : `fixed${EVIDENCE}`;
    return { code: 0, output };
  }
  override kill(): void {}
}

describe("local review in the job loop", () => {
  it("stores feedback, hands it to the fixer, and guards the review agent's gh", async () => {
    const dataDir = await tempDataDir();
    const repo = await mkdtemp(path.join(os.tmpdir(), "lr-local-loop-"));
    await execFileAsync("git", ["-C", repo, "init", "-b", "main"]);
    await execFileAsync("git", [
      "-C",
      repo,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "commit",
      "--allow-empty",
      "-m",
      "i",
    ]);
    await writeFile(path.join(repo, "p.md"), "# p\n");
    const config = { ...notifyTestConfig(dataDir), dryRun: true };
    await saveSettings(dataDir, {
      reviewOutput: "local",
      watchdog: { inactivityMs: 300_000, stageCapMs: 300_000, recoveryAttempts: 0 },
    });
    const job = await createJob(
      dataDir,
      {
        repoPath: repo,
        branch: "feat/local",
        promptFile: path.join(repo, "p.md"),
        maxRounds: 2,
        dryRun: true,
      },
      { model: "composer-2.5", dryRun: true, config },
    );
    assert.equal(job.effectiveSnapshot?.reviewOutput, "local");
    job.prUrl = "https://github.com/example/repo/pull/7";
    job.prNumber = 7;
    job.worktreePath = repo;
    const runner = new RecordingRunner();
    await runJobLoop(config, job, JobControl.fromPersisted(job), {
      agentRunner: runner,
      ghIdentity: async () => ({ kind: "none" }),
    });
    assert.equal(job.stage, "approved");
    // build, review r1, fix r1, review r2
    assert.equal(runner.prompts.length, 4);
    const [, review1, fix1, review2] = runner.prompts;
    assert.match(review1, /Local review mode/);
    assert.doesNotMatch(review1, /Post exactly ONE GitHub issue comment/);
    assert.match(fix1, /review feedback \(round 1, local review mode/);
    assert.match(fix1, /parser drops last line/);
    assert.match(fix1, /do NOT write anything to GitHub except commits/);
    assert.doesNotMatch(fix1, /add the same evidence to the PR body or a PR comment/);
    assert.match(review2, /previous review \(round 1, CHANGES; local only\)/);
    assert.equal(job.roundHistory![0].feedback, REVIEW_TEXT);
    assert.ok(job.roundHistory![0].fixSummary);
    if (process.platform !== "win32" && (await findRealGh())) {
      // Every agent stage (build, review, fix, review) gets the shim first on PATH (#294).
      for (const i of [0, 1, 2, 3]) {
        assert.equal(
          runner.paths[i].split(path.delimiter)[0],
          path.join(dataDir, "gh-guard"),
          `stage ${i} missing gh-guard`,
        );
      }
    }
  });
});
