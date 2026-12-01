/**
 * Review-round history and loop detection for the round-cap checkpoint (#277).
 *
 * The round cap is a checkpoint, not a stop: a PM bot (or the owner) reads the checkpoint event,
 * judges whether the fix→review loop is converging, and continues the job with one continue_job
 * call. These helpers give it the evidence: each round's findings and touched files, and a
 * simple repeat check across rounds.
 */
import { git as defaultGit } from "./github.js";
import { redactSecrets } from "./http-request.js";
import type { JobRecord, JobRoundSummary } from "./types.js";
import { roundTokensFor } from "./token-budget.js";

export const FINDINGS_PER_ROUND_MAX = 15;
export const FINDING_CHARS_MAX = 240;
export const FILES_PER_ROUND_MAX = 50;
/** Rounds kept on the job (oldest dropped). */
export const ROUND_HISTORY_MAX = 12;
/** Token-set Jaccard at or above this counts as the same finding. */
export const FINDING_REPEAT_SIMILARITY = 0.5;
/** Share of the latest round's findings seen before that flags a loop. */
export const LOOP_REPEAT_RATIO = 0.5;

const BULLET_RE = /^\s*(?:[-*•]|\d+[.)]|\[[ xX]\])\s+(.*\S)\s*$/;
const STOPWORDS = new Set(
  "the a an and or of to in on for with is are be this that it as at by from should must not no add use when then into than was were has have can".split(
    " ",
  ),
);

function clean(line: string): string {
  const s = redactSecrets(
    line
      .replace(/[`*_]+/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
  return s.length > FINDING_CHARS_MAX ? `${s.slice(0, FINDING_CHARS_MAX - 1)}…` : s;
}

/** Bullet / numbered lines from a reviewer message (VERDICT lines dropped), else first sentences. */
export function extractFindings(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const m = raw.match(BULLET_RE);
    if (!m) continue;
    const line = clean(m[1]);
    if (!line || /^verdict\s*:/i.test(line)) continue;
    if (!out.includes(line)) out.push(line);
    if (out.length >= FINDINGS_PER_ROUND_MAX) break;
  }
  if (out.length) return out;
  const prose = text
    .split("\n")
    .filter((l) => l.trim() && !/^\s*verdict\s*:/i.test(l) && !/^\s*#/.test(l))
    .join(" ");
  return prose
    .split(/(?<=[.!?])\s+/)
    .map(clean)
    .filter((s) => s.length > 12)
    .slice(0, 3);
}

function tokens(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, " ")
      .split(" ")
      .filter((t) => t.length >= 3 && !STOPWORDS.has(t)),
  );
}

export function findingSimilarity(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  return inter / (ta.size + tb.size - inter);
}

export type RepeatedFinding = {
  finding: string;
  round: number;
  seenInRound: number;
  similarity: number;
};

export type LoopAssessment = {
  suspected: boolean;
  /** Share of the latest CHANGES round's findings already raised in an earlier round. */
  repeatRatio: number;
  repeatedFindings: RepeatedFinding[];
  reasons: string[];
};

/** Flags a loop when the latest round mostly repeats earlier findings, or fixes stopped landing. */
export function assessLoop(history: JobRoundSummary[]): LoopAssessment {
  const changes = history.filter((r) => r.verdict === "CHANGES");
  const latest = changes.at(-1);
  const none: LoopAssessment = {
    suspected: false,
    repeatRatio: 0,
    repeatedFindings: [],
    reasons: [],
  };
  if (!latest || changes.length < 2) return none;
  const earlier = changes.slice(0, -1);
  const repeated: RepeatedFinding[] = [];
  for (const f of latest.findings) {
    let best: { round: number; similarity: number } | null = null;
    for (const r of earlier) {
      for (const g of r.findings) {
        const sim = findingSimilarity(f, g);
        if (sim >= FINDING_REPEAT_SIMILARITY && (!best || sim > best.similarity)) {
          best = { round: r.round, similarity: sim };
        }
      }
    }
    if (best) {
      repeated.push({
        finding: f,
        round: latest.round,
        seenInRound: best.round,
        similarity: Math.round(best.similarity * 100) / 100,
      });
    }
  }
  const repeatRatio = latest.findings.length
    ? Math.round((repeated.length / latest.findings.length) * 100) / 100
    : 0;
  const reasons: string[] = [];
  if (latest.findings.length && repeatRatio >= LOOP_REPEAT_RATIO) {
    reasons.push(
      `${repeated.length}/${latest.findings.length} of round ${latest.round}'s findings repeat earlier rounds`,
    );
  }
  const prev = changes.at(-2)!;
  if (latest.headSha && prev.headSha && latest.headSha === prev.headSha) {
    reasons.push(`no new commits between rounds ${prev.round} and ${latest.round}`);
  }
  return { suspected: reasons.length > 0, repeatRatio, repeatedFindings: repeated, reasons };
}

export type GitFn = typeof defaultGit;

async function changedFiles(
  cwd: string,
  from: string | null | undefined,
  to: string | null,
  gitFn: GitFn,
  /** `...` (merge-base) when `from` is the base tip, so base-only commits are not counted (#279). */
  range: ".." | "..." = "..",
): Promise<{ files: string[]; truncated: boolean }> {
  if (!from || !to || from === to) return { files: [], truncated: false };
  const res = await gitFn(cwd, ["diff", "--name-only", `${from}${range}${to}`]).catch(() => null);
  if (!res || res.code !== 0) return { files: [], truncated: false };
  const all = res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return { files: all.slice(0, FILES_PER_ROUND_MAX), truncated: all.length > FILES_PER_ROUND_MAX };
}

/** Append this round's summary to `job.roundHistory` (best effort; never throws). */
export async function recordReviewRound(
  job: JobRecord,
  opts: {
    verdict: "APPROVE" | "CHANGES";
    reviewerText: string;
    cwd: string;
    headSha: string | null;
    gitFn?: GitFn;
    nowIso?: string;
    /** Scoped review (#280): in-scope findings replace the parsed bullets when given. */
    findings?: string[];
    followUps?: string[];
    scopedApprove?: boolean;
    /** Local review mode: full feedback kept in runner state. */
    feedback?: string;
    postedToPr?: boolean;
  },
): Promise<JobRoundSummary> {
  const history = job.roundHistory ?? [];
  const prior = [...history].reverse().find((r) => r.round < job.reviewRound && r.headSha);
  const from = prior?.headSha ?? job.baseSha ?? null;
  const { files, truncated } = await changedFiles(
    opts.cwd,
    from,
    opts.headSha,
    opts.gitFn ?? defaultGit,
    prior?.headSha ? ".." : "...",
  ).catch(() => ({ files: [], truncated: false }));
  const entry: JobRoundSummary = {
    round: job.reviewRound,
    verdict: opts.verdict,
    at: opts.nowIso ?? new Date().toISOString(),
    findings:
      opts.verdict === "CHANGES"
        ? opts.findings?.length
          ? opts.findings.slice(0, FINDINGS_PER_ROUND_MAX)
          : extractFindings(opts.reviewerText)
        : [],
    filesChanged: files,
    ...(truncated ? { filesChangedTruncated: true } : {}),
    headSha: opts.headSha,
    ...(opts.followUps?.length
      ? { followUps: opts.followUps.slice(0, FINDINGS_PER_ROUND_MAX) }
      : {}),
    ...(opts.scopedApprove ? { scopedApprove: true } : {}),
    ...(opts.feedback ? { feedback: opts.feedback } : {}),
    ...(opts.postedToPr ? { postedToPr: true } : {}),
  };
  const tokens = roundTokensFor(job, entry.round);
  if (tokens) entry.tokens = tokens;
  // A re-run of the same round (continue after a crash) replaces its earlier entry.
  const next = history.filter((r) => r.round !== entry.round);
  next.push(entry);
  job.roundHistory = next.slice(-ROUND_HISTORY_MAX);
  return entry;
}
