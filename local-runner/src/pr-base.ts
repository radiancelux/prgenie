/**
 * The PR's base branch drives every diff, changed-file list and merge in the review/fix loop
 * (#279). A job whose PR targets `develop` must never be diffed against `main`.
 */
import { git as defaultGit, gh as defaultGh, type GhResult } from "./github.js";
import { restGetPull } from "./github-rest.js";
import { repoSlugFromPrUrl } from "./ci.js";
import type { JobRecord } from "./types.js";
import { baseBranchName, isSafeBaseBranch, remoteBaseRef } from "./base-branch.js";

export { baseBranchName, isSafeBaseBranch, remoteBaseRef };

export type BaseGitFn = (cwd: string, args: string[]) => Promise<GhResult>;
export type BaseGhFn = (cwd: string, args: string[]) => Promise<GhResult>;

/** `baseRefName` of the job's PR from GitHub, or null when unknown / unreachable. */
export async function fetchPrBaseRefName(
  cwd: string,
  job: Pick<JobRecord, "prNumber" | "prUrl" | "repoSlug">,
  ghFn: BaseGhFn = defaultGh,
): Promise<string | null> {
  if (job.prNumber == null) return null;
  const slug = repoSlugFromPrUrl(job.prUrl) ?? job.repoSlug ?? null;
  const pull = await restGetPull(cwd, job.prNumber, slug, ghFn).catch(() => null);
  const ref = pull?.base?.ref?.trim();
  return ref && isSafeBaseBranch(ref) ? ref : null;
}

export type JobBaseSync = {
  /** Short branch name, e.g. `develop`. */
  branch: string;
  /** Remote-tracking ref, e.g. `origin/develop`. */
  ref: string;
  source: "pr" | "input" | "job";
  /** Previous base when GitHub retargeted the PR since the last round. */
  previous: string | null;
  fetched: boolean;
};

/**
 * Resolve the job's base branch (PR `baseRefName` → explicit `input.base` → last recorded
 * `prBaseRefName`), `git fetch origin <base>`, and record it on the job (`prBaseRefName`,
 * `baseRef`, `baseSha`, `effectiveSnapshot.baseRef`) so merges, scoped CI and file lists use it.
 * Returns null when no base is known; callers then keep the repo default branch.
 */
export async function syncJobBase(
  job: JobRecord,
  cwd: string,
  opts: { gitFn?: BaseGitFn; ghFn?: BaseGhFn } = {},
): Promise<JobBaseSync | null> {
  const gitFn = opts.gitFn ?? defaultGit;
  let branch: string | null = null;
  let source: JobBaseSync["source"] = "pr";
  if (!job.dryRun && job.prNumber != null) {
    branch = await fetchPrBaseRefName(cwd, job, opts.ghFn ?? defaultGh);
  }
  if (!branch) {
    branch = baseBranchName(job.input.base);
    source = "input";
  }
  if (!branch) {
    branch = baseBranchName(job.prBaseRefName);
    source = "job";
  }
  if (!branch) return null;

  const ref = remoteBaseRef(branch);
  let fetched = false;
  if (!job.dryRun) {
    const res = await gitFn(cwd, [
      "fetch",
      "origin",
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ]).catch(() => null);
    fetched = res?.code === 0;
  }
  const tip = await gitFn(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).catch(() => null);
  const sha = tip?.code === 0 ? tip.stdout.trim() : "";

  const prior = baseBranchName(job.prBaseRefName);
  const previous = prior && prior !== branch ? prior : null;
  job.prBaseRefName = branch;
  job.baseRef = ref;
  if (sha) job.baseSha = sha;
  if (job.effectiveSnapshot) job.effectiveSnapshot.baseRef = ref;
  return { branch, ref, source, previous, fetched };
}

/** Prompt lines that pin the reviewer / fixer to the PR's base branch. */
export function baseBranchPromptSection(base: string, stage: "reviewing" | "fixing"): string {
  const ref = remoteBaseRef(base);
  if (stage === "reviewing") {
    return `\n\nBase branch: \`${base}\` (the PR merges into \`${base}\`). Review only this PR's changes against it: \`gh pr diff\` or \`git diff ${ref}...HEAD\` (merge-base diff). Do not diff against \`main\` or any other branch.`;
  }
  return `\n\nBase branch: \`${base}\`. Merge \`${ref}\` (not main) when you need the latest base: \`git merge ${ref}\`. Diff with \`git diff ${ref}...HEAD\`.`;
}
