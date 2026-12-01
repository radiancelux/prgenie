import type { RunnerConfig } from "./config.js";
import {
  jobGhEnvOverlay,
  prepareJobGhConfigDir,
  resolveGhIdentity,
  type ResolvedGhIdentity,
} from "./gh-identity.js";
import { git as defaultGit } from "./github.js";
import { currentJobEnv, runWithJobEnv, type JobEnvContext } from "./job-env.js";
import {
  isGitHubRemoteUrl,
  repoOwnerNameFromPrUrl,
  repoOwnerNameFromRemoteUrl,
} from "./repo-display.js";
import { loadSettings } from "./settings.js";
import type { JobRecord } from "./types.js";

/**
 * Job gh identity outside the job loop (#286).
 *
 * The job loop runs inside {@link runWithJobEnv} with the job's resolved account (#274). Runner
 * work that touches a job's repo from the serve/MCP process (CI watch, draft→ready, doc checks,
 * merge watch, worktree cleanup, continue_job, start preflight, archive) goes through
 * {@link withJobGhIdentity} instead, so it uses the same account (githubAccounts → env token →
 * auto-detect) rather than whatever account is globally active. The token is cached in memory
 * only and reaches child processes through env, never logs.
 */

/** `PRGENIE_RUNNER_GH_IDENTITY=off` turns per-job identity off everywhere (#274). */
export function ghIdentityDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(0|off|false)$/i.test(env.PRGENIE_RUNNER_GH_IDENTITY?.trim() ?? "");
}

/** GitHub `owner/repo` for a job, from its clone URL, slug, PR URL, or the checkout's origin. */
export async function jobGithubOwnerRepo(job: JobRecord): Promise<string | null> {
  const remote = job.input.remote?.trim();
  if (remote) return isGitHubRemoteUrl(remote) ? repoOwnerNameFromRemoteUrl(remote) : null;
  const repoPath = job.input.repoPath?.trim();
  if (repoPath) {
    const origin = await defaultGit(repoPath, ["remote", "get-url", "origin"]);
    const url = origin.code === 0 ? origin.stdout.trim() : "";
    if (url) return isGitHubRemoteUrl(url) ? repoOwnerNameFromRemoteUrl(url) : null;
  }
  const slug = job.repoSlug?.trim();
  if (slug?.includes("/")) return slug;
  return repoOwnerNameFromPrUrl(job.prUrl);
}

export type RepoGhIdentityDeps = {
  /** Resolver (tests). Defaults to {@link resolveGhIdentity} with runner settings. */
  resolve?: (
    ownerRepo: string,
    accountsMap: Record<string, string> | null,
  ) => Promise<ResolvedGhIdentity>;
  /** Owner/repo lookup (tests). */
  ownerRepo?: (job: JobRecord) => Promise<string | null>;
  now?: () => number;
};

/** Resolved identities stay valid this long; failures are retried sooner. */
export const GH_IDENTITY_CACHE_MS = 10 * 60_000;
export const GH_IDENTITY_FAIL_CACHE_MS = 60_000;

type CacheEntry = { at: number; ctx: JobEnvContext | null };
const cache = new Map<string, CacheEntry>();
const ownerRepoCache = new Map<string, string | null>();

let defaultDeps: RepoGhIdentityDeps = {};

/** Test hook: identity deps every call site uses when it passes none. Pass null to reset. */
export function setRepoGhIdentityDepsForTests(deps: RepoGhIdentityDeps | null): void {
  defaultDeps = deps ?? {};
  clearRepoGhIdentityCache();
}

/** Drop cached identities (tests, or after githubAccounts changes). */
export function clearRepoGhIdentityCache(): void {
  cache.clear();
  ownerRepoCache.clear();
}

async function identityContext(
  config: RunnerConfig,
  ownerRepo: string,
  deps: RepoGhIdentityDeps,
): Promise<JobEnvContext | null> {
  const now = deps.now?.() ?? Date.now();
  const settings = await loadSettings(config.dataDir).catch(() => null);
  const accountsMap = settings?.githubAccounts ?? null;
  const key = `${config.dataDir}\u0000${ownerRepo.toLowerCase()}\u0000${JSON.stringify(accountsMap ?? {})}`;
  const hit = cache.get(key);
  if (hit) {
    const ttl = hit.ctx ? GH_IDENTITY_CACHE_MS : GH_IDENTITY_FAIL_CACHE_MS;
    if (now - hit.at < ttl) return hit.ctx;
  }
  const resolved = await (
    deps.resolve ?? ((repo, map) => resolveGhIdentity({ ownerRepo: repo, accountsMap: map }))
  )(ownerRepo, accountsMap).catch(() => null);
  let ctx: JobEnvContext | null = null;
  if (resolved?.ok) {
    // Shared runner-side config dir: config.yml only, never hosts.yml (no stored accounts).
    const configDir = await prepareJobGhConfigDir(config.dataDir, "_runner");
    ctx = {
      env: jobGhEnvOverlay(resolved.token, configDir, resolved.account),
      ghAccount: resolved.account,
    };
  }
  cache.set(key, { at: now, ctx });
  return ctx;
}

/**
 * Run `fn` as the gh account for `ownerRepo`. Falls back to the global account when identity is
 * off, the repo is not on GitHub, or no account resolves (the call then fails or succeeds as it
 * did before #286).
 */
export async function withRepoGhIdentity<T>(
  config: RunnerConfig,
  ownerRepo: string | null,
  fn: () => Promise<T>,
  deps: RepoGhIdentityDeps = defaultDeps,
): Promise<T> {
  if (currentJobEnv()) return fn();
  if (!ownerRepo || ghIdentityDisabled()) return fn();
  const ctx = await identityContext(config, ownerRepo, deps);
  return ctx ? runWithJobEnv(ctx, fn) : fn();
}

/** Run `fn` as the job's gh account (see {@link withRepoGhIdentity}). Dry runs keep the global env. */
export async function withJobGhIdentity<T>(
  config: RunnerConfig,
  job: JobRecord,
  fn: () => Promise<T>,
  deps: RepoGhIdentityDeps = defaultDeps,
): Promise<T> {
  if (currentJobEnv() || job.dryRun || ghIdentityDisabled()) return fn();
  let ownerRepo: string | null;
  if (deps.ownerRepo) {
    ownerRepo = await deps.ownerRepo(job).catch(() => null);
  } else {
    // The repo never changes for a job; skip the `git remote` spawn on every CI tick.
    const cached = ownerRepoCache.get(job.id);
    ownerRepo = cached !== undefined ? cached : await jobGithubOwnerRepo(job).catch(() => null);
    if (cached === undefined) {
      if (ownerRepoCache.size > 500) ownerRepoCache.clear();
      ownerRepoCache.set(job.id, ownerRepo);
    }
  }
  return withRepoGhIdentity(config, ownerRepo, fn, deps);
}
