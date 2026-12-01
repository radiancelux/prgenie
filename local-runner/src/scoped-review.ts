/**
 * Scoped review mode (#280). The reviewer splits its findings into in-scope (blocking: the PR's
 * own change is wrong or incomplete) and follow-ups (pre-existing or adjacent problems outside the
 * PR's scope). Follow-ups never block approval: the runner files them as GitHub issues or lists
 * them in one PR comment, and a CHANGES verdict whose findings are all follow-ups becomes APPROVE,
 * so a small fix can converge instead of growing round after round.
 */
import { redactSecrets } from "./http-request.js";
import { findingSimilarity, FINDING_REPEAT_SIMILARITY } from "./round-history.js";
import type { FollowUpTarget, JobFollowUp, JobRecord } from "./types.js";

/** Follow-ups filed per round / per job (a runaway reviewer cannot flood the tracker). */
export const FOLLOW_UPS_PER_ROUND_MAX = 5;
export const FOLLOW_UPS_PER_JOB_MAX = 15;
const TITLE_MAX = 120;
const DETAIL_MAX = 1_500;

export const SCOPED_REVIEW_SUPPLEMENT = `

Scoped review (runner mode): judge only whether THIS PR's change is correct and complete for its task.
End your final message with these two sections, then the VERDICT line:

IN-SCOPE:
- <blocking finding about code this PR adds or changes, or a requirement of its task it misses>

FOLLOW-UPS:
- <title> — <one-line detail: a problem outside this PR's scope (pre-existing code, unrelated files, nice-to-haves)>

Write "- none" under a section with nothing in it. Follow-ups do NOT block: the runner files them separately.
Use VERDICT: CHANGES only when IN-SCOPE has at least one finding; otherwise VERDICT: APPROVE.
`;

export type ScopedFindings = {
  /** True when the message had an IN-SCOPE or FOLLOW-UPS section. */
  structured: boolean;
  inScope: string[];
  followUps: Array<{ title: string; detail?: string }>;
};

const HEADING_RE =
  /^\s*(?:#{1,6}\s*)?\**\s*(in[- ]scope|follow[- ]?ups?|out[- ]of[- ]scope)\b[^:\n]*:?\**\s*$/i;
const BULLET_RE = /^\s*(?:[-*•]|\d+[.)])\s+(.*\S)\s*$/;
const NONE_RE = /^(none|n\/a|nothing|-)\.?$/i;

function cleanLine(s: string, max: number): string {
  const t = redactSecrets(
    s
      .replace(/[`*_]+/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Parse IN-SCOPE / FOLLOW-UPS sections from a reviewer's final message. */
export function parseScopedFindings(text: string): ScopedFindings {
  const out: ScopedFindings = { structured: false, inScope: [], followUps: [] };
  let section: "in" | "follow" | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const h = raw.match(HEADING_RE);
    if (h) {
      out.structured = true;
      section = /^in/i.test(h[1]) ? "in" : "follow";
      continue;
    }
    if (/^\s*verdict\s*:/i.test(raw)) {
      section = null;
      continue;
    }
    if (!section) continue;
    if (/^\s*#/.test(raw)) {
      section = null;
      continue;
    }
    const m = raw.match(BULLET_RE);
    if (!m) continue;
    const body = m[1].trim();
    if (NONE_RE.test(body.replace(/[`*_]+/g, "").trim())) continue;
    if (section === "in") {
      const line = cleanLine(body, 240);
      if (line && !out.inScope.includes(line)) out.inScope.push(line);
    } else {
      const [titleRaw, ...rest] = body.split(/\s+[—–]\s+|\s+-\s+/);
      const title = cleanLine(titleRaw, TITLE_MAX);
      const detail = rest.length ? cleanLine(rest.join(" — "), DETAIL_MAX) : undefined;
      if (title && !out.followUps.some((f) => f.title === title)) {
        out.followUps.push(detail ? { title, detail } : { title });
      }
    }
  }
  return out;
}

export type ScopedVerdict = {
  verdict: "APPROVE" | "CHANGES";
  /** True when a CHANGES verdict was turned into APPROVE because every finding was a follow-up. */
  scopedApprove: boolean;
};

/**
 * Follow-ups never block: a CHANGES verdict with structured sections, no in-scope finding and at
 * least one follow-up is an approval. Unstructured messages keep the reviewer's verdict.
 */
export function resolveScopedVerdict(
  verdict: "APPROVE" | "CHANGES",
  findings: ScopedFindings,
): ScopedVerdict {
  if (
    verdict === "CHANGES" &&
    findings.structured &&
    findings.inScope.length === 0 &&
    findings.followUps.length > 0
  ) {
    return { verdict: "APPROVE", scopedApprove: true };
  }
  return { verdict, scopedApprove: false };
}

/** Follow-ups not already filed on this job (fuzzy match on title), capped per round and job. */
export function newFollowUps(
  job: JobRecord,
  candidates: ScopedFindings["followUps"],
): ScopedFindings["followUps"] {
  const filed = job.followUps ?? [];
  const room = Math.max(0, FOLLOW_UPS_PER_JOB_MAX - filed.length);
  const out: ScopedFindings["followUps"] = [];
  for (const c of candidates) {
    if (out.length >= Math.min(room, FOLLOW_UPS_PER_ROUND_MAX)) break;
    const dup = [...filed.map((f) => f.title), ...out.map((f) => f.title)].some(
      (t) => t === c.title || findingSimilarity(t, c.title) >= FINDING_REPEAT_SIMILARITY,
    );
    if (!dup) out.push(c);
  }
  return out;
}

export function followUpIssueBody(
  job: JobRecord,
  f: { title: string; detail?: string },
  round: number,
): string {
  const pr = job.prUrl ? `PR ${job.prUrl}` : `branch \`${job.input.branch}\``;
  return [
    f.detail ?? f.title,
    "",
    `Found by the PR Genie reviewer (scoped review, round ${round}) while reviewing ${pr}. It is outside that PR's scope, so it was filed here instead of blocking the PR.`,
  ].join("\n");
}

export function followUpCommentBody(
  items: Array<{ title: string; detail?: string; url?: string | null }>,
  round: number,
  scopedApprove: boolean,
): string {
  const lines = [
    `**Scoped review follow-ups (round ${round})** — outside this PR's scope; not blocking.`,
    "",
    ...items.map((i) => {
      const link = i.url ? ` (${i.url})` : "";
      return `- ${i.title}${i.detail ? ` — ${i.detail}` : ""}${link}`;
    }),
  ];
  if (scopedApprove) {
    lines.push(
      "",
      "No in-scope findings remain, so the runner treats this round as **VERDICT: APPROVE**.",
    );
  }
  return lines.join("\n");
}

export type FollowUpDeps = {
  createIssue: (issue: {
    title: string;
    body: string;
  }) => Promise<{ ok: true; url: string } | { ok: false; error: string }>;
  postComment: (body: string) => Promise<boolean>;
  log: (line: string) => Promise<void> | void;
};

/**
 * File this round's new follow-ups (`issue`: one GitHub issue each, then one PR comment linking
 * them; `comment`: the PR comment only) and record them on the job. Never throws.
 */
export async function fileFollowUps(
  job: JobRecord,
  round: number,
  items: ScopedFindings["followUps"],
  target: FollowUpTarget | "local",
  scopedApprove: boolean,
  deps: FollowUpDeps,
): Promise<JobFollowUp[]> {
  const recorded: JobFollowUp[] = [];
  for (const f of items) {
    const entry: JobFollowUp = {
      round,
      title: f.title,
      ...(f.detail ? { detail: f.detail } : {}),
      filedAs: target,
    };
    if (target === "issue") {
      try {
        const res = await deps.createIssue({
          title: f.title,
          body: followUpIssueBody(job, f, round),
        });
        if (res.ok) entry.url = res.url;
        else entry.error = res.error;
      } catch (err) {
        entry.error = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      }
    }
    recorded.push(entry);
  }
  job.followUps = [...(job.followUps ?? []), ...recorded];
  if (target === "local") {
    // Local review mode: nothing goes to GitHub; follow-ups live on the job and in notify.
    if (recorded.length) {
      await deps.log(`[runner] Scoped review: ${recorded.length} follow-up(s) kept local.`);
    }
    return recorded;
  }
  if (recorded.length || scopedApprove) {
    const posted = await deps
      .postComment(followUpCommentBody(recorded, round, scopedApprove))
      .catch(() => false);
    const issues = recorded.filter((r) => r.url).length;
    await deps.log(
      `[runner] Scoped review: ${recorded.length} follow-up(s)` +
        (target === "issue" ? `, ${issues} filed as issues` : "") +
        (posted ? "; posted PR comment." : "; could not post PR comment."),
    );
  }
  return recorded;
}

export function scopedReviewEnabled(
  job: JobRecord,
  settings: { scopedReview?: { enabled: boolean } },
): boolean {
  const snap = job.effectiveSnapshot?.scopedReview;
  if (snap !== undefined) return snap;
  if (job.input.scopedReview !== undefined) return job.input.scopedReview;
  return Boolean(settings.scopedReview?.enabled);
}

export function followUpTargetFor(
  job: JobRecord,
  settings: { scopedReview?: { followUpTarget: FollowUpTarget } },
): FollowUpTarget {
  return (
    job.effectiveSnapshot?.followUpTarget ??
    job.input.followUpTarget ??
    settings.scopedReview?.followUpTarget ??
    "comment"
  );
}
