/**
 * Local-only review mode (`reviewOutput: "local"`). Nothing is written to GitHub except commits
 * (and the runner opening or adopting the draft PR, then marking it ready). Review verdict and
 * feedback, and the fixer's summary, stay in runner state (roundHistory), show on the dashboard,
 * and ride along in notify payloads.
 *
 * Guards: every agent stage's prompt is rewritten so it does not comment, review, label, or edit
 * the PR; a `gh` shim on the agent's PATH refuses write commands (POSIX; `git push` and
 * `gh pr create --draft` still work); the runner itself does not post PR comments; after every
 * stage the runner checks the PR for new comments or reviews by the job's account (`postedToPr`).
 */
import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "./http-request.js";
import type { JobRecord, JobRoundSummary, ReviewOutput } from "./types.js";

export const REVIEW_OUTPUTS: readonly ReviewOutput[] = ["pr", "local"];
/** Feedback kept per round (chars); the tail wins because the verdict sits at the end. */
export const LOCAL_FEEDBACK_MAX = 20_000;
/** Feedback included in notify payloads (chars). */
export const NOTIFY_FEEDBACK_MAX = 4_000;

export function reviewOutputFor(
  job: JobRecord,
  settings: { reviewOutput?: ReviewOutput },
): ReviewOutput {
  return (
    job.effectiveSnapshot?.reviewOutput ?? job.input.reviewOutput ?? settings.reviewOutput ?? "pr"
  );
}

export function isLocalReview(job: JobRecord, settings: { reviewOutput?: ReviewOutput }): boolean {
  return reviewOutputFor(job, settings) === "local";
}

export const LOCAL_REVIEW_SUPPLEMENT = `

Local review mode (runner setting): do NOT write anything to GitHub. No \`gh pr comment\`, \`gh pr review\`, \`gh issue\`, or \`gh api\` POST/PATCH/PUT/DELETE, and no comments, reviews, labels or edits by any other route. This overrides any instruction above to post a comment. Read the diff locally (\`git diff\`, \`gh pr diff\`, \`gh pr view\` are fine). Put your complete review, with any required headings, in your FINAL MESSAGE; the runner stores it and hands it to the fixer. End that message with exactly one line: VERDICT: APPROVE or VERDICT: CHANGES.
`;

const POSTING_REPLACEMENTS: Array<[RegExp, string]> = [
  [
    /Read the PR diff and existing comments\. Post exactly ONE GitHub issue comment on the pull request \(same timeline as `gh pr comment <N>` or POST \.\.\.\/issues\/<N>\/comments\)\./,
    "Read the PR diff (locally or with read-only gh commands). Do not post anything to GitHub; write your review as your final message.",
  ],
  [
    /Post exactly ONE GitHub issue comment on the pull request \(same timeline as `gh pr comment <N>`\)\./,
    "Do not post anything to GitHub; write your review as your final message.",
  ],
  [/Your single PR comment \(before the verdict line\)/g, "Your review (before the verdict line)"],
  [/Your comment MUST end with/g, "Your final message MUST end with"],
  [/prior review comments/g, "the prior round's review feedback (below)"],
  [
    /The runner will verify challenger findings and post exactly one combined PR comment\./,
    "The runner will verify challenger findings and keep the combined review local.",
  ],
];

/** Rewrite the built-in prompts' "post a PR comment" lines for local mode, then add the rules. */
export function localizeReviewPrompt(prompt: string): string {
  let out = prompt;
  for (const [re, to] of POSTING_REPLACEMENTS) out = out.replace(re, to);
  if (out.includes(LOCAL_REVIEW_SUPPLEMENT.trim())) return out;
  return out + LOCAL_REVIEW_SUPPLEMENT;
}

export const LOCAL_WORK_SUPPLEMENT = `

Local review mode (runner setting): do NOT write anything to GitHub except commits (\`git commit\` / \`git push\`) and, if you still need to open the pull request, \`gh pr create --draft\`. Do not comment, review, label, close, or edit the PR (no \`gh pr comment\`, \`gh pr edit\`, \`gh pr review\`, \`gh issue\`, labels, or \`gh api\` POST/PATCH/PUT/DELETE). This overrides any instruction above to add evidence or a summary to the PR body or a PR comment. Put your summary and any PROVE: EVIDENCE or plan section in your FINAL MESSAGE only; the runner stores it locally and shows it on the dashboard.
`;

const WORK_POSTING_REPLACEMENTS: Array<[RegExp, string]> = [
  [
    /When a PR exists, also add the same evidence to the PR body or a PR comment so the reviewer and fixer can see it\./g,
    "Put that evidence only in your final message (local review mode: do not add it to the PR body or a PR comment).",
  ],
  [
    /When a PR exists, also add the same evidence to the PR body or a PR comment\./g,
    "Put that evidence only in your final message (local review mode: do not add it to the PR body or a PR comment).",
  ],
  [
    /When you open or update the PR, also paste the same section into the PR body so reviewers see it\./g,
    "Put that section only in your final message (local review mode: do not paste it into the PR body).",
  ],
  [
    /When you open or update the PR, also paste the same section into the PR body\./g,
    "Put that section only in your final message (local review mode: do not paste it into the PR body).",
  ],
];

/** Rewrite implement/fix (and other non-review) prompts so they never comment or edit the PR. */
export function localizeWorkPrompt(prompt: string): string {
  let out = prompt;
  for (const [re, to] of WORK_POSTING_REPLACEMENTS) out = out.replace(re, to);
  if (out.includes(LOCAL_WORK_SUPPLEMENT.trim())) return out;
  return out + LOCAL_WORK_SUPPLEMENT;
}

/** Local-mode rewrite for any agent stage (#294). */
export function localizeAgentPrompt(
  prompt: string,
  stage: "building" | "reviewing" | "fixing",
): string {
  return stage === "reviewing" ? localizeReviewPrompt(prompt) : localizeWorkPrompt(prompt);
}

/** Redacted, size-capped reviewer feedback for runner state. */
export function capFeedback(text: string, max = LOCAL_FEEDBACK_MAX): string {
  const t = redactSecrets(text.trim());
  return t.length > max ? `…\n${t.slice(t.length - max)}` : t;
}

export function latestLocalFeedback(job: JobRecord): JobRoundSummary | null {
  const rounds = (job.roundHistory ?? []).filter((r) => r.feedback);
  return rounds.at(-1) ?? null;
}

/** Fix-prompt section: the fixer gets the review here instead of from PR comments. */
export function localFixSection(job: JobRecord): string {
  const r = latestLocalFeedback(job);
  if (!r) {
    return "\n\n--- review feedback (local review mode) ---\nThe review for this round was kept local and no feedback text was captured. Re-read the diff and the task, fix what is incomplete, and do not look for PR comments.";
  }
  return `\n\n--- review feedback (round ${r.round}, local review mode; it is NOT on the PR) ---\nAddress every in-scope finding below. Do not look for or post PR comments.\n\n${r.feedback}`;
}

/** Re-review section: the previous round's local feedback, so the reviewer can check the fixes. */
export function priorLocalFeedbackSection(job: JobRecord): string {
  const prev = (job.roundHistory ?? [])
    .filter((r) => r.feedback && r.round < job.reviewRound)
    .at(-1);
  if (!prev) return "";
  return `\n\n--- previous review (round ${prev.round}, ${prev.verdict}; local only) ---\n${capFeedback(prev.feedback!, 8_000)}`;
}

export type NotifyLocalReview = {
  round: number;
  verdict: "APPROVE" | "CHANGES";
  feedback: string;
  truncated: boolean;
  postedToPr?: boolean;
};

/** Latest local review for notify payloads (null when the job does not review locally). */
export function notifyLocalReview(job: JobRecord): NotifyLocalReview | null {
  const r = latestLocalFeedback(job);
  if (!r) return null;
  const fb = r.feedback!;
  const truncated = fb.length > NOTIFY_FEEDBACK_MAX;
  return {
    round: r.round,
    verdict: r.verdict,
    feedback: truncated ? `…\n${fb.slice(fb.length - NOTIFY_FEEDBACK_MAX)}` : fb,
    truncated,
    ...(r.postedToPr ? { postedToPr: true } : {}),
  };
}

// ── gh write guard ──────────────────────────────────────────────────────────

const WRITE_SUBCOMMANDS: Record<string, Set<string>> = {
  pr: new Set(["comment", "review", "edit", "close", "reopen", "merge", "ready", "lock", "unlock"]),
  issue: new Set([
    "create",
    "comment",
    "edit",
    "close",
    "reopen",
    "delete",
    "lock",
    "unlock",
    "pin",
    "unpin",
    "transfer",
    "develop",
  ]),
  label: new Set(["create", "edit", "delete", "clone"]),
};
const API_FIELD_FLAGS = new Set(["-f", "-F", "--field", "--raw-field", "--input"]);

/** True when a gh argv would write to GitHub (what the local review guard refuses). */
export function isGhWriteCommand(argv: string[]): boolean {
  // Drop global flags that take a value (`-R owner/repo`) so the value is not read as a command.
  const args: string[] = [];
  const raw = argv.filter((a) => a !== "");
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "-R" || raw[i] === "--repo") i += 1;
    else args.push(raw[i]);
  }
  const cmd = args.findIndex((a) => !a.startsWith("-"));
  if (cmd < 0) return false;
  const top = args[cmd];
  if (top === "api") {
    let method: string | null = null;
    let fields = false;
    for (let i = cmd + 1; i < args.length; i++) {
      const a = args[i];
      if (a === "-X" || a === "--method") method = (args[i + 1] ?? "").toUpperCase();
      else if (a.startsWith("--method=")) method = a.slice(9).toUpperCase();
      else if (a.startsWith("-X") && a.length > 2) method = a.slice(2).toUpperCase();
      else if (API_FIELD_FLAGS.has(a) || /^(--field|--raw-field|--input)=/.test(a)) fields = true;
      if (/^graphql$/i.test(a) && fields) return true;
    }
    if (method) return method !== "GET" && method !== "HEAD";
    return fields; // gh api defaults to POST when fields are given
  }
  const sub = args.slice(cmd + 1).find((a) => !a.startsWith("-"));
  return Boolean(sub && WRITE_SUBCOMMANDS[top]?.has(sub));
}

/**
 * Node source of the shim. Its check mirrors {@link isGhWriteCommand} (kept as plain JS so a
 * bundler cannot rename it); tests run both over the same cases.
 */
export function ghGuardScript(realGh: string): string {
  return `#!/usr/bin/env node
// PR Genie local review guard: refuses gh commands that write to GitHub.
"use strict";
const { spawnSync } = require("node:child_process");
const WRITE = ${JSON.stringify(
    Object.fromEntries(Object.entries(WRITE_SUBCOMMANDS).map(([k, v]) => [k, [...v]])),
  )};
const FIELD_FLAGS = ${JSON.stringify([...API_FIELD_FLAGS])};
function isWrite(argv) {
  const args = [];
  const raw = argv.filter((a) => a !== "");
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "-R" || raw[i] === "--repo") i += 1;
    else args.push(raw[i]);
  }
  const cmd = args.findIndex((a) => !a.startsWith("-"));
  if (cmd < 0) return false;
  const top = args[cmd];
  if (top === "api") {
    let method = null;
    let fields = false;
    for (let i = cmd + 1; i < args.length; i++) {
      const a = args[i];
      if (a === "-X" || a === "--method") method = String(args[i + 1] || "").toUpperCase();
      else if (a.startsWith("--method=")) method = a.slice(9).toUpperCase();
      else if (a.startsWith("-X") && a.length > 2) method = a.slice(2).toUpperCase();
      else if (FIELD_FLAGS.includes(a) || /^(--field|--raw-field|--input)=/.test(a)) fields = true;
      if (/^graphql$/i.test(a) && fields) return true;
    }
    if (method) return method !== "GET" && method !== "HEAD";
    return fields;
  }
  const sub = args.slice(cmd + 1).find((a) => !a.startsWith("-"));
  return Boolean(sub && WRITE[top] && WRITE[top].includes(sub));
}
const argv = process.argv.slice(2);
if (isWrite(argv)) {
  process.stderr.write("prgenie: blocked in local review mode (no GitHub writes). Put your review in your final message instead.\\n");
  process.exit(1);
}
const res = spawnSync(${JSON.stringify(realGh)}, argv, { stdio: "inherit" });
process.exit(res.status === null ? 1 : res.status);
`;
}

/** First executable `gh` on PATH, skipping the guard's own directory. */
export async function findRealGh(
  basePath: string | undefined = process.env.PATH,
  guardDir?: string,
): Promise<string | null> {
  for (const dir of (basePath ?? "").split(path.delimiter)) {
    if (!dir || (guardDir && path.resolve(dir) === path.resolve(guardDir))) continue;
    const file = path.join(dir, "gh");
    try {
      await access(file, fsConstants.X_OK);
      return file;
    } catch {
      // keep looking
    }
  }
  return null;
}

/**
 * Write the gh shim under `<dataDir>/gh-guard/` and return the PATH overlay for the review agent,
 * or null when it cannot apply (Windows, or no gh on PATH).
 */
export async function ghGuardEnv(
  dataDir: string,
  basePath: string | undefined = process.env.PATH,
): Promise<Record<string, string> | null> {
  if (process.platform === "win32") return null;
  const dir = path.join(dataDir, "gh-guard");
  const realGh = await findRealGh(basePath, dir);
  if (!realGh) return null;
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "gh");
  await writeFile(file, ghGuardScript(realGh), "utf8");
  await chmod(file, 0o755);
  return {
    PATH: `${dir}${path.delimiter}${basePath ?? ""}`,
    PRGENIE_LOCAL_REVIEW: "1",
  };
}
