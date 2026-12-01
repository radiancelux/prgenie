/** Pure helpers for a job's base branch name (#279). No I/O, safe to import anywhere. */

const SAFE_BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/;

/** `origin/develop`, `refs/heads/develop`, `refs/remotes/origin/develop` → `develop`. */
export function baseBranchName(ref: string | null | undefined): string | null {
  const v = ref?.trim();
  if (!v || v.toLowerCase() === "auto") return null;
  const short = v
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "");
  return isSafeBaseBranch(short) ? short : null;
}

export function isSafeBaseBranch(name: string): boolean {
  return SAFE_BRANCH_RE.test(name) && !name.endsWith("/") && !name.endsWith(".lock");
}

/** Remote-tracking ref the runner diffs and merges against for `branch`. */
export function remoteBaseRef(branch: string): string {
  return `origin/${branch}`;
}
