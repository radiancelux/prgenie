import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  fileFollowUps,
  FOLLOW_UPS_PER_ROUND_MAX,
  followUpTargetFor,
  newFollowUps,
  parseScopedFindings,
  resolveScopedVerdict,
  scopedReviewEnabled,
} from "./scoped-review.js";
import { recordReviewRound } from "./round-history.js";
import { makeJob, tempDataDir } from "./notify-test-fixtures.js";

const REVIEW = [
  "Looks mostly fine.",
  "",
  "IN-SCOPE:",
  "- none",
  "",
  "FOLLOW-UPS:",
  "- Retry logic in sync.ts swallows errors — pre-existing; not touched by this PR",
  "- README install section is outdated",
  "",
  "VERDICT: CHANGES",
].join("\n");

describe("scoped review (#280)", () => {
  it("parses IN-SCOPE and FOLLOW-UPS sections", () => {
    const f = parseScopedFindings(REVIEW);
    assert.equal(f.structured, true);
    assert.deepEqual(f.inScope, []);
    assert.deepEqual(f.followUps, [
      {
        title: "Retry logic in sync.ts swallows errors",
        detail: "pre-existing; not touched by this PR",
      },
      { title: "README install section is outdated" },
    ]);
  });

  it("only follow-ups → APPROVE; any in-scope finding keeps CHANGES", () => {
    assert.deepEqual(resolveScopedVerdict("CHANGES", parseScopedFindings(REVIEW)), {
      verdict: "APPROVE",
      scopedApprove: true,
    });
    const blocking = REVIEW.replace("- none", "- New parser drops the last line");
    const f = parseScopedFindings(blocking);
    assert.deepEqual(f.inScope, ["New parser drops the last line"]);
    assert.equal(resolveScopedVerdict("CHANGES", f).verdict, "CHANGES");
  });

  it("an unstructured review keeps the reviewer's verdict", () => {
    const f = parseScopedFindings("- something is off\nVERDICT: CHANGES");
    assert.equal(f.structured, false);
    assert.deepEqual(resolveScopedVerdict("CHANGES", f), {
      verdict: "CHANGES",
      scopedApprove: false,
    });
  });

  it("dedupes follow-ups already filed and caps per round", async () => {
    const job = await makeJob(await tempDataDir(), "s1", "reviewing", {
      followUps: [{ round: 1, title: "README install section is outdated", filedAs: "comment" }],
    });
    const fresh = newFollowUps(job, parseScopedFindings(REVIEW).followUps);
    assert.deepEqual(
      fresh.map((f) => f.title),
      ["Retry logic in sync.ts swallows errors"],
    );
    const many = [
      "Login page flickers",
      "Cache eviction ignores TTL",
      "Docs typo in FAQ",
      "Webhook retries unbounded",
      "Logo blurry on retina",
      "CSV export drops header",
      "Timezone shown as UTC",
    ].map((title) => ({ title }));
    assert.equal(newFollowUps(job, many).length, FOLLOW_UPS_PER_ROUND_MAX);
  });

  it("files GitHub issues then one PR comment, recording URLs and errors", async () => {
    const job = await makeJob(await tempDataDir(), "s2", "reviewing", {
      prUrl: "https://github.com/example/repo/pull/7",
    });
    const issues: string[] = [];
    const comments: string[] = [];
    let n = 0;
    const filed = await fileFollowUps(
      job,
      2,
      [{ title: "A" }, { title: "B", detail: "b detail" }],
      "issue",
      true,
      {
        createIssue: async (i) => {
          issues.push(i.title);
          n += 1;
          return n === 1
            ? { ok: true, url: "https://github.com/example/repo/issues/9" }
            : { ok: false, error: "HTTP 403" };
        },
        postComment: async (b) => {
          comments.push(b);
          return true;
        },
        log: () => undefined,
      },
    );
    assert.deepEqual(issues, ["A", "B"]);
    assert.equal(filed[0].url, "https://github.com/example/repo/issues/9");
    assert.equal(filed[1].error, "HTTP 403");
    assert.equal(job.followUps!.length, 2);
    assert.equal(comments.length, 1);
    assert.match(comments[0], /issues\/9/);
    assert.match(comments[0], /VERDICT: APPROVE/);
  });

  it("comment target never opens issues", async () => {
    const job = await makeJob(await tempDataDir(), "s3", "reviewing");
    let created = 0;
    const comments: string[] = [];
    await fileFollowUps(job, 1, [{ title: "X" }], "comment", false, {
      createIssue: async () => {
        created += 1;
        return { ok: true, url: "u" };
      },
      postComment: async (b) => {
        comments.push(b);
        return true;
      },
      log: () => undefined,
    });
    assert.equal(created, 0);
    assert.equal(comments.length, 1);
    assert.doesNotMatch(comments[0], /VERDICT/);
  });

  it("is off by default; job snapshot / input / settings decide", async () => {
    const job = await makeJob(await tempDataDir(), "s4", "reviewing");
    assert.equal(scopedReviewEnabled(job, {}), false);
    assert.equal(scopedReviewEnabled(job, { scopedReview: { enabled: true } }), true);
    job.input.scopedReview = false;
    assert.equal(scopedReviewEnabled(job, { scopedReview: { enabled: true } }), false);
    assert.equal(followUpTargetFor(job, {}), "comment");
    job.input.followUpTarget = "issue";
    assert.equal(followUpTargetFor(job, {}), "issue");
  });

  it("round history keeps only in-scope findings for loop detection", async () => {
    const job = await makeJob(await tempDataDir(), "s5", "reviewing", { reviewRound: 1 });
    const entry = await recordReviewRound(job, {
      verdict: "CHANGES",
      reviewerText: REVIEW.replace("- none", "- New parser drops the last line"),
      cwd: "/nonexistent",
      headSha: null,
      findings: ["New parser drops the last line"],
      followUps: ["README install section is outdated"],
    });
    assert.deepEqual(entry.findings, ["New parser drops the last line"]);
    assert.deepEqual(entry.followUps, ["README install section is outdated"]);
  });
});
