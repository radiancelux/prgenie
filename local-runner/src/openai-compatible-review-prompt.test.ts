import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  OPENAI_COMPATIBLE_NO_TOOLS_RULE,
  attachOpenAiCompatibleReviewPrompt,
  buildOpenAiCompatibleReviewPrompt,
  packOpenAiCompatibleReviewContext,
} from "./openai-compatible-review-prompt.js";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

async function repoWithChange(): Promise<{ dir: string; range: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "oa-review-ctx-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  await mkdir(path.join(dir, "docs"), { recursive: true });
  await writeFile(
    path.join(dir, "docs/guide.md"),
    "# Guide\n\nOriginal intro paragraph.\n",
    "utf8",
  );
  git(dir, ["add", "docs/guide.md"]);
  git(dir, ["commit", "-m", "base"]);
  await writeFile(
    path.join(dir, "docs/guide.md"),
    "# Guide\n\nUpdated intro with a unique phrase ALPHA-SMOKE-LINE.\n\nA second added paragraph about fallback routing.\n",
    "utf8",
  );
  git(dir, ["add", "docs/guide.md"]);
  git(dir, ["commit", "-m", "change"]);
  return { dir, range: "HEAD~1...HEAD" };
}

describe("openai-compatible review prompt packing (#299)", () => {
  it("states that the review has no tools and must not pretend to run commands", () => {
    const packed = {
      section: "\n\n=== Packed review context (provided by the runner) ===\n--- Scoped diff ---\n",
      diff: "diff",
      filesIncluded: [],
      filesOmitted: [],
      error: null,
    };
    const out = attachOpenAiCompatibleReviewPrompt("Please review this PR.", packed);
    assert.match(out, /completions-only/);
    assert.match(out, /no tools/);
    assert.match(out, /do not suggest, request, or pretend to run/i);
    assert.ok(out.includes(OPENAI_COMPATIBLE_NO_TOOLS_RULE.trim()));
  });

  it("packs the scoped diff and changed file contents", async () => {
    const { dir, range } = await repoWithChange();
    const packed = await packOpenAiCompatibleReviewContext({
      cwd: dir,
      baseRef: range,
      contextLimit: 16_384,
    });
    assert.equal(packed.error, null);
    assert.match(packed.diff, /ALPHA-SMOKE-LINE/);
    assert.match(packed.diff, /fallback routing/);
    assert.ok(packed.filesIncluded.includes("docs/guide.md"));
    assert.match(packed.section, /ALPHA-SMOKE-LINE/);
    assert.match(packed.section, /--- File docs\/guide.md \(HEAD\) ---/);
    const prompt = await buildOpenAiCompatibleReviewPrompt({
      prompt: "Review the change.",
      cwd: dir,
      baseRef: range,
      contextLimit: 16_384,
    });
    assert.match(prompt, /no tools/);
    assert.match(prompt, /ALPHA-SMOKE-LINE/);
    assert.doesNotMatch(prompt, /run `git diff`/);
  });

  it("prefers keeping the diff when the context budget is tight", async () => {
    const { dir, range } = await repoWithChange();
    const packed = await packOpenAiCompatibleReviewContext({
      cwd: dir,
      baseRef: range,
      contextLimit: 900,
      reserveTokens: 700,
    });
    assert.equal(packed.error, null);
    assert.match(packed.diff, /ALPHA-SMOKE-LINE/);
    // File bodies may be omitted, but the unique diff line must remain.
    assert.match(packed.section, /ALPHA-SMOKE-LINE/);
  });
});
