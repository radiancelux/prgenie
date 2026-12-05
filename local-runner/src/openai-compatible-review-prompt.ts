/**
 * Completions-only review context for the openai-compatible driver (#299).
 * The model has no tools, so the runner packs the scoped diff and changed-file
 * contents into the prompt (within the context budget).
 */
import { git as defaultGit, type GhResult } from "./github.js";
import { estimatePromptTokens } from "./openai-compatible-context.js";
import { remoteBaseRef, baseBranchName } from "./base-branch.js";

export type ReviewGitFn = (cwd: string, args: string[]) => Promise<GhResult>;

export const OPENAI_COMPATIBLE_NO_TOOLS_RULE = `

This review is completions-only: you have no tools and cannot run commands. Do not suggest, request, or pretend to run shell, git, or gh commands. The runner already attached the full scoped diff and the changed files' contents below; treat that as the complete change. Review only what is provided.
`;

const BINARY_RE = /\0/;
const FILE_BUDGET_MIN_TOKENS = 256;

export type PackedReviewContext = {
  section: string;
  diff: string;
  filesIncluded: string[];
  filesOmitted: string[];
  error: string | null;
};

function diffRange(baseRef: string | null | undefined): string {
  const raw = baseRef?.trim();
  if (!raw) return "HEAD";
  if (raw.includes("...")) return raw;
  const name = baseBranchName(raw);
  const ref =
    raw.startsWith("origin/") || raw.startsWith("refs/") ? raw : name ? remoteBaseRef(name) : raw;
  return `${ref}...HEAD`;
}

function isProbablyBinary(content: string): boolean {
  return BINARY_RE.test(content) || content.includes("\u0000");
}

/**
 * Pack `git diff <base>...HEAD` plus each changed file's current contents, preferring
 * the full diff when the context budget is tight.
 */
export async function packOpenAiCompatibleReviewContext(opts: {
  cwd: string;
  baseRef?: string | null;
  contextLimit: number;
  /** Tokens reserved for the rest of the review prompt (instructions, etc.). */
  reserveTokens?: number;
  gitFn?: ReviewGitFn;
}): Promise<PackedReviewContext> {
  const gitFn = opts.gitFn ?? defaultGit;
  const range = diffRange(opts.baseRef);
  const budget = Math.max(1024, opts.contextLimit - Math.max(0, opts.reserveTokens ?? 0));
  const empty = (error: string | null, extra = ""): PackedReviewContext => ({
    section: formatSection("", [], [], error, extra),
    diff: "",
    filesIncluded: [],
    filesOmitted: [],
    error,
  });

  const diffRes = await gitFn(opts.cwd, ["diff", range]).catch((err) => ({
    code: 1,
    stdout: "",
    stderr: err instanceof Error ? err.message : String(err),
  }));
  if (diffRes.code !== 0) {
    const msg = (diffRes.stderr || diffRes.stdout || "git diff failed").trim().slice(0, 300);
    return empty(`could not read scoped diff (${range}): ${msg}`);
  }
  const diff = diffRes.stdout;
  const namesRes = await gitFn(opts.cwd, ["diff", "--name-only", "-z", range]).catch(() => null);
  const names =
    namesRes?.code === 0 && namesRes.stdout
      ? namesRes.stdout
          .split("\0")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  const files: Array<{ path: string; content: string }> = [];
  const filesOmitted: string[] = [];
  for (const filePath of names) {
    const shown = await gitFn(opts.cwd, ["show", `HEAD:${filePath}`]).catch(() => null);
    if (!shown || shown.code !== 0) {
      filesOmitted.push(filePath);
      continue;
    }
    if (isProbablyBinary(shown.stdout)) {
      filesOmitted.push(`${filePath} (binary)`);
      continue;
    }
    files.push({ path: filePath, content: shown.stdout });
  }

  const headerTokens = estimatePromptTokens(formatSection("", [], [], null));
  let available = budget - headerTokens;
  let usedDiff = diff;
  const diffTokens = estimatePromptTokens(diffBlock(diff, range));
  if (diffTokens > Math.max(available, 0)) {
    const targetChars = Math.max(0, Math.floor(available * 3.5 * 0.92));
    usedDiff =
      diff.slice(0, targetChars) +
      "\n\n[runner] Diff truncated to fit the OpenAI-compatible contextLimit.\n";
    available = 0;
  } else {
    available -= diffTokens;
  }

  const included: Array<{ path: string; content: string }> = [];
  for (const f of files) {
    const block = fileBlock(f.path, f.content);
    const tokens = estimatePromptTokens(block);
    if (tokens > available || available < FILE_BUDGET_MIN_TOKENS) {
      filesOmitted.push(f.path);
      continue;
    }
    included.push(f);
    available -= tokens;
  }

  const section = formatSection(usedDiff, included, filesOmitted, null, range);
  return {
    section,
    diff: usedDiff,
    filesIncluded: included.map((f) => f.path),
    filesOmitted,
    error: null,
  };
}

function diffBlock(diff: string, range: string): string {
  const body = diff.trimEnd() || "(empty diff)";
  return `--- Scoped diff (${range}) ---\n${body}\n`;
}

function fileBlock(filePath: string, content: string): string {
  return `--- File ${filePath} (HEAD) ---\n${content.trimEnd()}\n`;
}

function formatSection(
  diff: string,
  files: Array<{ path: string; content: string }>,
  omitted: string[],
  error: string | null,
  rangeOrExtra = "",
): string {
  const parts = ["\n\n=== Packed review context (provided by the runner) ===\n"];
  if (error) {
    parts.push(`The runner could not attach a scoped diff: ${error}\n`);
    return parts.join("");
  }
  const range = rangeOrExtra || "HEAD";
  parts.push(diffBlock(diff, range));
  if (files.length) {
    parts.push("--- Changed file contents ---\n");
    for (const f of files) parts.push(fileBlock(f.path, f.content));
  }
  if (omitted.length) {
    parts.push(
      `[runner] Omitted from packed contents (${omitted.length}): ${omitted.join(", ")}\n`,
    );
  }
  return parts.join("");
}

/** Append the no-tools rule and packed context. Idempotent for the rule text. */
export function attachOpenAiCompatibleReviewPrompt(
  prompt: string,
  packed: PackedReviewContext,
): string {
  let out = prompt;
  if (!out.includes(OPENAI_COMPATIBLE_NO_TOOLS_RULE.trim())) {
    out += OPENAI_COMPATIBLE_NO_TOOLS_RULE;
  }
  out += packed.section;
  return out;
}

export async function buildOpenAiCompatibleReviewPrompt(opts: {
  prompt: string;
  cwd: string;
  baseRef?: string | null;
  contextLimit: number;
  gitFn?: ReviewGitFn;
}): Promise<string> {
  const reserveTokens = estimatePromptTokens(opts.prompt + OPENAI_COMPATIBLE_NO_TOOLS_RULE);
  const packed = await packOpenAiCompatibleReviewContext({
    cwd: opts.cwd,
    baseRef: opts.baseRef,
    contextLimit: opts.contextLimit,
    reserveTokens,
    gitFn: opts.gitFn,
  });
  return attachOpenAiCompatibleReviewPrompt(opts.prompt, packed);
}
