import type { PrInfo } from "./github.js";
import type { GhFn } from "./github-rate-limit.js";
import { ghWithGithubRetry, isGithubRateLimitResult } from "./github-rate-limit.js";
import type { GhResult } from "./spawn-cmd.js";
import { repoSlugFromPrUrl } from "./ci.js";

export type RestGh = GhFn;

function repoApiPrefix(repoSlug: string | null | undefined): string {
  const slug = repoSlug?.trim();
  if (slug && slug.includes("/")) return `repos/${slug}`;
  return "repos/{owner}/{repo}";
}

export function headRefForBranch(repoSlug: string | null | undefined, branch: string): string {
  const owner = repoSlug?.split("/")[0]?.trim();
  if (owner) return `${owner}:${branch}`;
  return branch;
}

async function resolveHeadQualifier(
  cwd: string,
  branch: string,
  repoSlug: string | null | undefined,
  gh: RestGh,
): Promise<string> {
  const slug = resolveRepoSlug(repoSlug, null);
  if (slug?.includes("/")) return headRefForBranch(slug, branch);
  const res = await ghWithGithubRetry(
    cwd,
    ["api", "repos/{owner}/{repo}", "--jq", ".owner.login"],
    gh,
  );
  const owner = res.stdout.trim();
  if (owner) return `${owner}:${branch}`;
  return branch;
}

type RestPull = {
  number?: number;
  html_url?: string;
  state?: string;
  draft?: boolean;
  merged_at?: string | null;
  mergeable?: boolean | null;
  mergeable_state?: string;
  head?: { sha?: string };
  /** Branch the PR merges into (#279). */
  base?: { ref?: string };
};

function parsePullInfo(row: RestPull): PrInfo | null {
  if (typeof row.number === "number" && row.html_url) {
    return { number: row.number, url: row.html_url };
  }
  return null;
}

/** `gh api` often prints only a short message on stderr; validation details are on stdout (JSON). */
function ghApiCombinedOutput(res: GhResult): string {
  return `${res.stderr}\n${res.stdout}`.trim();
}

function isPrAlreadyExistsMessage(text: string): boolean {
  return /already exists|A pull request already exists/i.test(text);
}

function isGitHubValidation422(res: GhResult): boolean {
  return /\b422\b/.test(ghApiCombinedOutput(res));
}

async function restListOpenPrsForHead(
  cwd: string,
  branch: string,
  repoSlug: string | null | undefined,
  gh: RestGh,
  retry: boolean,
): Promise<{ pr: PrInfo | null; res: GhResult }> {
  const prefix = repoApiPrefix(resolveRepoSlug(repoSlug, null));
  const head = resolveRepoSlug(repoSlug, null)?.includes("/")
    ? headRefForBranch(resolveRepoSlug(repoSlug, null), branch)
    : await resolveHeadQualifier(cwd, branch, repoSlug, gh);
  const args = [
    "api",
    "-X",
    "GET",
    `${prefix}/pulls`,
    "-f",
    `head=${head}`,
    "-f",
    "state=open",
    "-f",
    "per_page=5",
  ];
  const res = retry ? await ghWithGithubRetry(cwd, args, gh) : await gh(cwd, args);
  if (res.code !== 0 || !res.stdout.trim()) return { pr: null, res };
  try {
    const rows = JSON.parse(res.stdout) as RestPull[];
    if (!Array.isArray(rows) || rows.length === 0) return { pr: null, res };
    return { pr: parsePullInfo(rows[0]), res };
  } catch {
    return { pr: null, res };
  }
}

export async function restFindOpenPrForBranch(
  cwd: string,
  branch: string,
  repoSlug: string | null | undefined,
  gh: RestGh,
): Promise<PrInfo | null> {
  const { pr } = await restListOpenPrsForHead(cwd, branch, repoSlug, gh, true);
  return pr;
}

/** Single REST attempt — for continue paths that must not hold the HTTP response on backoff. */
export async function restFindOpenPrForBranchOnce(
  cwd: string,
  branch: string,
  repoSlug: string | null | undefined,
  gh: RestGh,
): Promise<{ pr: PrInfo | null; res: GhResult }> {
  return restListOpenPrsForHead(cwd, branch, repoSlug, gh, false);
}

export async function restGetPull(
  cwd: string,
  prNumber: number,
  repoSlug: string | null | undefined,
  gh: RestGh,
): Promise<RestPull | null> {
  const prefix = repoApiPrefix(resolveRepoSlug(repoSlug, null));
  const res = await ghWithGithubRetry(cwd, ["api", `${prefix}/pulls/${prNumber}`], gh);
  if (res.code !== 0 || !res.stdout.trim()) return null;
  try {
    return JSON.parse(res.stdout) as RestPull;
  } catch {
    return null;
  }
}

export async function restCreateDraftPull(
  cwd: string,
  branch: string,
  title: string,
  base: string,
  repoSlug: string | null | undefined,
  gh: RestGh,
): Promise<{ ok: true; pr: PrInfo } | { ok: false; error: string; transient?: boolean }> {
  const prefix = repoApiPrefix(resolveRepoSlug(repoSlug, null));
  const res = await ghWithGithubRetry(
    cwd,
    [
      "api",
      "-X",
      "POST",
      `${prefix}/pulls`,
      "-f",
      `title=${title}`,
      "-f",
      `head=${branch}`,
      "-f",
      `base=${base}`,
      "-f",
      "draft=true",
      "-f",
      `body=${title}`,
    ],
    gh,
  );
  if (res.code === 0 && res.stdout.trim()) {
    try {
      const row = JSON.parse(res.stdout) as RestPull;
      const pr = parsePullInfo(row);
      if (pr) return { ok: true, pr };
    } catch {
      // fall through
    }
  }
  const err = ghApiCombinedOutput(res) || "REST pull create failed";
  if (isGithubRateLimitResult(res)) {
    return { ok: false, error: err.slice(0, 400), transient: true };
  }
  if (isPrAlreadyExistsMessage(err) || isGitHubValidation422(res)) {
    const existing =
      (await restFindOpenPrForBranch(cwd, branch, repoSlug, gh)) ??
      (await findExistingPrFallback(cwd, branch, repoSlug, gh, err));
    if (existing) return { ok: true, pr: existing };
  }
  if (isGithubNotFound(res)) {
    return {
      ok: false,
      error:
        `${err.slice(0, 300)} — GitHub returned 404: the gh account in use cannot see this repo ` +
        `(check the job's gh account; see githubAccounts in runner settings, #274)`,
    };
  }
  return { ok: false, error: err.slice(0, 400) };
}

function isGithubNotFound(res: GhResult): boolean {
  return /\b404\b|Not Found/i.test(ghApiCombinedOutput(res));
}

const PR_URL_RE = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/;

/** PR URL printed in an error (e.g. `gh pr create`: "a pull request for branch ... already exists: <url>"). */
export function prInfoFromText(text: string): PrInfo | null {
  const m = text.match(PR_URL_RE);
  if (!m) return null;
  return { url: m[0], number: Number(m[1]) };
}

/**
 * Second way to find the branch's PR when the REST `head=` list misses it (#274): the URL in a
 * create error, then `gh pr view <branch>` (GraphQL, also matches cross-owner heads). Open PRs only.
 */
export async function findExistingPrFallback(
  cwd: string,
  branch: string,
  repoSlug: string | null | undefined,
  gh: RestGh,
  errorText = "",
): Promise<PrInfo | null> {
  const fromText = prInfoFromText(errorText);
  if (fromText) return fromText;
  const slug = resolveRepoSlug(repoSlug, null);
  const args = ["pr", "view", branch, "--json", "number,url,state"];
  if (slug?.includes("/")) args.push("--repo", slug);
  const res = await gh(cwd, args);
  if (res.code !== 0 || !res.stdout.trim()) return null;
  try {
    const row = JSON.parse(res.stdout) as { number?: number; url?: string; state?: string };
    if ((row.state ?? "").toUpperCase() !== "OPEN") return null;
    if (typeof row.number === "number" && row.url) return { number: row.number, url: row.url };
  } catch {
    // ignore
  }
  return null;
}

/**
 * Mark a draft PR ready for review with `gh pr ready` (GraphQL `markPullRequestReadyForReview`).
 * The REST `PATCH pulls/N draft=false` that used to live here returns 200 but GitHub ignores the
 * `draft` field, so the PR silently stayed a draft (#286). Callers must re-read the PR to confirm.
 */
export async function ghMarkPullReady(
  cwd: string,
  prNumber: number,
  repoSlug: string | null | undefined,
  gh: RestGh,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const slug = resolveRepoSlug(repoSlug, null);
  const args = ["pr", "ready", String(prNumber)];
  if (slug?.includes("/")) args.push("--repo", slug);
  const res = await ghWithGithubRetry(cwd, args, gh);
  if (res.code === 0) return { ok: true };
  const err = ghApiCombinedOutput(res) || "gh pr ready failed";
  if (/already .?ready/i.test(err)) return { ok: true };
  return { ok: false, error: err.slice(0, 400) };
}

export async function restPostIssueComment(
  cwd: string,
  prNumber: number,
  body: string,
  repoSlug: string | null | undefined,
  gh: RestGh,
): Promise<boolean> {
  const prefix = repoApiPrefix(resolveRepoSlug(repoSlug, null));
  const res = await ghWithGithubRetry(
    cwd,
    ["api", "-X", "POST", `${prefix}/issues/${prNumber}/comments`, "-f", `body=${body}`],
    gh,
  );
  return res.code === 0;
}

/** Open a GitHub issue (#280 scoped-review follow-ups). Returns its URL, or an error line. */
export async function restCreateIssue(
  cwd: string,
  issue: { title: string; body: string },
  repoSlug: string | null | undefined,
  gh: RestGh,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const prefix = repoApiPrefix(resolveRepoSlug(repoSlug, null));
  const res = await ghWithGithubRetry(
    cwd,
    [
      "api",
      "-X",
      "POST",
      `${prefix}/issues`,
      "-f",
      `title=${issue.title}`,
      "-f",
      `body=${issue.body}`,
      "--jq",
      ".html_url",
    ],
    gh,
  );
  const url = res.stdout.trim();
  if (res.code === 0 && /^https?:\/\//.test(url)) return { ok: true, url };
  const err = (res.stderr || res.stdout || `gh exited ${res.code}`).split("\n")[0].trim();
  return { ok: false, error: err.slice(0, 200) };
}

export type CheckRunRow = {
  name?: string;
  status?: string;
  conclusion?: string | null;
  details_url?: string;
  html_url?: string;
};

export async function restFetchCheckRunsForRef(
  cwd: string,
  sha: string,
  repoSlug: string | null | undefined,
  gh: RestGh,
): Promise<CheckRunRow[]> {
  const prefix = repoApiPrefix(resolveRepoSlug(repoSlug, null));
  const res = await ghWithGithubRetry(
    cwd,
    ["api", "-X", "GET", `${prefix}/commits/${sha}/check-runs`, "-f", "per_page=100"],
    gh,
  );
  if (res.code !== 0 || !res.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(res.stdout) as { check_runs?: CheckRunRow[] };
    return Array.isArray(parsed.check_runs) ? parsed.check_runs : [];
  } catch {
    return [];
  }
}

export function resolveRepoSlug(
  explicit: string | null | undefined,
  prUrl: string | null | undefined,
): string | null {
  return explicit?.trim() || repoSlugFromPrUrl(prUrl) || null;
}

export function ghRestOrGraphql(
  cwd: string,
  args: string[],
  gh: GhFn,
  wrapped: (cwd: string, args: string[], gh: GhFn) => Promise<GhResult> = ghWithGithubRetry,
): Promise<GhResult> {
  return wrapped(cwd, args, gh);
}
