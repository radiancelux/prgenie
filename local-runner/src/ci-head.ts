import type { CiStatusInfo, JobRecord } from "./types.js";

/**
 * CI status keyed by head SHA (#290). A recorded status describes one commit; once the job pushes
 * a new head it is stale. Marking it pending for the new head makes the CI watcher poll on its
 * next tick (pending is polled every tick) instead of keeping an old `failure`/`success` for up to
 * the settled interval, and blocks draft→ready until CI reports on the pushed commit.
 */

/** How long a freshly pushed head wins over a poll that still reports an older PR head. */
export const PUSHED_HEAD_GRACE_MS = 10 * 60_000;

export function markCiPendingForPushedHead(
  job: JobRecord,
  headSha: string | null | undefined,
  nowIso: string = new Date().toISOString(),
): boolean {
  const sha = headSha?.trim();
  if (!sha) return false;
  job.pushedHeadSha = sha;
  job.pushedAt = nowIso;
  if (job.ciStatus?.headSha === sha) return false;
  const prev = job.ciStatus;
  job.ciStatus = {
    status: "pending",
    summary: `waiting for CI on ${sha.slice(0, 7)}`,
    checkedAt: nowIso,
    source: prev?.source && prev.source !== "doc-checks" ? prev.source : "github",
    headSha: sha,
    ...(prev?.checksUrl ? { checksUrl: prev.checksUrl } : {}),
    ...(prev?.mergedAt !== undefined ? { mergedAt: prev.mergedAt } : {}),
  };
  return true;
}

/** The job pushed a head that the recorded CI status is not for. */
export function ciStatusStaleForPushedHead(job: JobRecord): boolean {
  const pushed = job.pushedHeadSha?.trim();
  if (!pushed) return false;
  return job.ciStatus?.headSha !== pushed;
}

/**
 * A poll result reports an older PR head than the one the job just pushed (GitHub not caught up
 * yet): keep the pending status for the pushed head instead of resurrecting the old result.
 */
export function pollIsBehindPushedHead(
  live: Pick<JobRecord, "pushedHeadSha" | "pushedAt">,
  next: Pick<CiStatusInfo, "headSha">,
  nowMs: number = Date.now(),
): boolean {
  const pushed = live.pushedHeadSha?.trim();
  const seen = next.headSha?.trim();
  if (!pushed || !seen || pushed === seen) return false;
  const at = live.pushedAt ? Date.parse(live.pushedAt) : NaN;
  return Number.isFinite(at) && nowMs - at < PUSHED_HEAD_GRACE_MS;
}
