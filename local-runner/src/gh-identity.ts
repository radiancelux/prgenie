import { copyFile, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnCommand, type GhResult } from "./spawn-cmd.js";

/**
 * Per-job GitHub identity (#274).
 *
 * The runner never relies on (or changes) gh's global active account for job work. For each job it
 * picks the gh account that can access the job's repo, then runs every job child process with
 * `GH_TOKEN`/`GITHUB_TOKEN` for that account and a private `GH_CONFIG_DIR`, so an agent's
 * `gh auth switch` cannot change the account other jobs (or the user) see.
 */

/** Runs `gh` against the user's global gh config with the given env (no job overlay). */
export type GhExec = (args: string[], env: NodeJS.ProcessEnv) => Promise<GhResult>;

export const defaultGhExec: GhExec = (args, env) => spawnCommand("gh", os.homedir(), args, env);

const TOKEN_ENV_KEYS = ["GH_TOKEN", "GITHUB_TOKEN"] as const;

/** Env for talking to the user's global gh config: env tokens removed so `-u <user>` is honored. */
export function globalGhEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of TOKEN_ENV_KEYS) delete env[k];
  env.GH_PROMPT_DISABLED = "1";
  return env;
}

/** Where gh keeps its global config (mirrors gh's own lookup order). */
export function globalGhConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.GH_CONFIG_DIR?.trim();
  if (explicit) return explicit;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(xdg, "gh");
  if (process.platform === "win32" && env.AppData?.trim()) {
    return path.join(env.AppData.trim(), "GitHub CLI");
  }
  return path.join(os.homedir(), ".config", "gh");
}

export type GhAccountList = { accounts: string[]; active: string | null };

/** Parses `gh auth status` (gh ≥ 2.40 multi-account output) for github.com accounts. */
export function parseGhAuthStatus(text: string): GhAccountList {
  const accounts: string[] = [];
  let active: string | null = null;
  let current: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/Logged in to github\.com (?:account|as) ([A-Za-z0-9-]+)/i);
    if (m) {
      current = m[1];
      if (!accounts.includes(current)) accounts.push(current);
      continue;
    }
    if (current && /Active account:\s*true/i.test(line)) active = current;
  }
  if (!active && accounts.length === 1) active = accounts[0];
  return { accounts, active };
}

export async function listGhAccounts(runGh: GhExec = defaultGhExec): Promise<GhAccountList> {
  // Exits non-zero when any stored token is invalid; the listing is still printed.
  const res = await runGh(["auth", "status", "--hostname", "github.com"], globalGhEnv());
  return parseGhAuthStatus(`${res.stdout}\n${res.stderr}`);
}

/** Token for one stored account. The value must only ever be passed through env, never logged. */
export async function ghTokenForAccount(
  user: string,
  runGh: GhExec = defaultGhExec,
): Promise<string | null> {
  const res = await runGh(["auth", "token", "--hostname", "github.com", "-u", user], globalGhEnv());
  const token = res.stdout.trim();
  return res.code === 0 && token && !/\s/.test(token) ? token : null;
}

export type RepoAccess = { ok: true; push: boolean } | { ok: false; reason: string };

function shortGhError(res: GhResult): string {
  const text = `${res.stderr}\n${res.stdout}`;
  const http = text.match(/HTTP (\d{3})[^\n]*/);
  if (http) return http[0].trim().slice(0, 120);
  if (/not found/i.test(text)) return "404 Not Found";
  const first = text.trim().split(/\r?\n/)[0] ?? "";
  return (first || `gh exited ${res.code}`).slice(0, 120);
}

export async function checkRepoAccess(
  ownerRepo: string,
  token: string,
  runGh: GhExec = defaultGhExec,
): Promise<RepoAccess> {
  const res = await runGh(["api", `repos/${ownerRepo}`, "--jq", ".permissions.push"], {
    ...globalGhEnv(),
    GH_TOKEN: token,
  });
  if (res.code !== 0) return { ok: false, reason: shortGhError(res) };
  return { ok: true, push: res.stdout.trim() === "true" };
}

/** Settings map: `"owner/repo"` or `"owner"` → gh username. Exact repo beats owner. */
export function configuredGhAccountFor(
  ownerRepo: string,
  map: Record<string, string> | null | undefined,
): string | null {
  if (!map) return null;
  const want = ownerRepo.toLowerCase();
  const owner = want.split("/")[0];
  let ownerHit: string | null = null;
  for (const [key, user] of Object.entries(map)) {
    const k = key.trim().toLowerCase();
    const u = typeof user === "string" ? user.trim() : "";
    if (!k || !u) continue;
    if (k === want) return u;
    if (k === owner) ownerHit = u;
  }
  return ownerHit;
}

export type GhIdentityAttempt = { account: string; result: string };

export type ResolvedGhIdentity =
  | {
      ok: true;
      /** Account name, or `GH_TOKEN (env)` when the runner's own env token was used. */
      account: string;
      token: string;
      source: "config" | "env" | "auto";
      /** Account can read but not push (agents will fail to push). */
      readOnly: boolean;
      tried: GhIdentityAttempt[];
    }
  | { ok: false; error: string; tried: GhIdentityAttempt[] };

export type ResolveGhIdentityInput = {
  ownerRepo: string;
  accountsMap?: Record<string, string> | null;
  env?: NodeJS.ProcessEnv;
  exec?: GhExec;
};

function formatTried(tried: GhIdentityAttempt[]): string {
  return tried.length ? tried.map((t) => `${t.account}: ${t.result}`).join("; ") : "none";
}

/**
 * Pick the gh account for a repo: the configured account when the settings map names one
 * (no fallback — a wrong mapping should fail loudly), else an env token, else every stored
 * gh account (active first), preferring one with push access.
 */
export async function resolveGhIdentity(
  input: ResolveGhIdentityInput,
): Promise<ResolvedGhIdentity> {
  const runGh = input.exec ?? defaultGhExec;
  const env = input.env ?? process.env;
  const { ownerRepo } = input;
  const tried: GhIdentityAttempt[] = [];

  const configured = configuredGhAccountFor(ownerRepo, input.accountsMap);
  if (configured) {
    const token = await ghTokenForAccount(configured, runGh);
    if (!token) {
      tried.push({ account: configured, result: "no stored gh token (run gh auth login)" });
    } else {
      const access = await checkRepoAccess(ownerRepo, token, runGh);
      if (access.ok) {
        tried.push({ account: configured, result: access.push ? "ok" : "ok (read-only)" });
        return {
          ok: true,
          account: configured,
          token,
          source: "config",
          readOnly: !access.push,
          tried,
        };
      }
      tried.push({ account: configured, result: access.reason });
    }
    return {
      ok: false,
      tried,
      error:
        `GitHub access check failed for ${ownerRepo}: configured gh account ${configured} ` +
        `cannot access it (${formatTried(tried)}). Fix githubAccounts in runner settings or ` +
        `run gh auth login for that account.`,
    };
  }

  let readOnlyHit: Extract<ResolvedGhIdentity, { ok: true }> | null = null;
  const envToken = TOKEN_ENV_KEYS.map((k) => env[k]?.trim()).find((v) => v);
  if (envToken) {
    const access = await checkRepoAccess(ownerRepo, envToken, runGh);
    const account = "GH_TOKEN (env)";
    if (access.ok) {
      tried.push({ account, result: access.push ? "ok" : "ok (read-only)" });
      const hit = { ok: true as const, account, token: envToken, source: "env" as const, tried };
      if (access.push) return { ...hit, readOnly: false };
      readOnlyHit = { ...hit, readOnly: true };
    } else {
      tried.push({ account, result: access.reason });
    }
  }

  const { accounts, active } = await listGhAccounts(runGh);
  const ordered = active ? [active, ...accounts.filter((a) => a !== active)] : accounts;
  for (const account of ordered) {
    const token = await ghTokenForAccount(account, runGh);
    if (!token) {
      tried.push({ account, result: "no stored gh token" });
      continue;
    }
    const access = await checkRepoAccess(ownerRepo, token, runGh);
    if (!access.ok) {
      tried.push({ account, result: access.reason });
      continue;
    }
    tried.push({ account, result: access.push ? "ok" : "ok (read-only)" });
    if (access.push) {
      return { ok: true, account, token, source: "auto", readOnly: false, tried };
    }
    readOnlyHit ??= { ok: true, account, token, source: "auto", readOnly: true, tried };
  }
  if (readOnlyHit) return { ...readOnlyHit, tried };

  return {
    ok: false,
    tried,
    error:
      `GitHub access check failed for ${ownerRepo}: no gh account can access it ` +
      `(tried ${formatTried(tried)}). Run gh auth login for an account with access, or map ` +
      `one in runner settings githubAccounts (e.g. {"${ownerRepo.split("/")[0]}": "<gh user>"}).`,
  };
}

/** Per-job gh config dir: global config.yml (aliases, prefs) but never hosts.yml (accounts). */
export async function prepareJobGhConfigDir(
  dataDir: string,
  jobId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const dir = path.join(dataDir, "gh-config", jobId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await copyFile(
    path.join(globalGhConfigDir(env), "config.yml"),
    path.join(dir, "config.yml"),
  ).catch(() => undefined);
  await rm(path.join(dir, "hosts.yml"), { force: true }).catch(() => undefined);
  return dir;
}

/**
 * Env overlay for one job. `GIT_CONFIG_*` routes git https auth for github.com through
 * `gh auth git-credential`, which reads `GH_TOKEN`, so pushes use the job's account too.
 */
export function jobGhEnvOverlay(
  token: string,
  configDir: string,
  account: string,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const overlay: Record<string, string> = {
    GH_TOKEN: token,
    GITHUB_TOKEN: token,
    GH_CONFIG_DIR: configDir,
    GH_PROMPT_DISABLED: "1",
    PRGENIE_GH_ACCOUNT: account,
  };
  if (!base.GIT_CONFIG_COUNT?.trim()) {
    overlay.GIT_CONFIG_COUNT = "2";
    overlay.GIT_CONFIG_KEY_0 = "credential.https://github.com.helper";
    overlay.GIT_CONFIG_VALUE_0 = "";
    overlay.GIT_CONFIG_KEY_1 = "credential.https://github.com.helper";
    overlay.GIT_CONFIG_VALUE_1 = "!gh auth git-credential";
  }
  return overlay;
}

/**
 * Backstop: an agent that bypasses the private `GH_CONFIG_DIR` could still switch the global
 * active account. Restore the account that was active when the job started.
 */
export async function restoreGlobalGhAccountIfChanged(
  expected: string | null,
  log: (line: string) => void | Promise<void>,
  runGh: GhExec = defaultGhExec,
): Promise<boolean> {
  if (!expected) return false;
  const now = await listGhAccounts(runGh);
  if (!now.active || now.active === expected) return false;
  if (!now.accounts.includes(expected)) return false;
  const res = await runGh(
    ["auth", "switch", "--hostname", "github.com", "-u", expected],
    globalGhEnv(),
  );
  await log(
    res.code === 0
      ? `[runner] warning: global gh active account changed to ${now.active} during this job; restored ${expected} (#274)`
      : `[runner] warning: global gh active account changed to ${now.active} during this job; could not restore ${expected}`,
  );
  return res.code === 0;
}

export const GH_ACCOUNT_PROMPT_RULE = `--- GitHub account (runner rule) ---
This job is already authenticated to GitHub for this repo through GH_TOKEN. Never run \`gh auth switch\`, \`gh auth login\`, \`gh auth logout\`, or \`gh auth setup-git\`, and do not change GH_TOKEN, GITHUB_TOKEN, or GH_CONFIG_DIR. Other jobs run in parallel and share the machine's gh accounts. If a gh or git command fails with 404 or a permission error, say so in your final message instead of switching accounts.`;

export function withGhAccountPromptRule(prompt: string): string {
  if (prompt.includes("--- GitHub account (runner rule) ---")) return prompt;
  return `${prompt}\n\n${GH_ACCOUNT_PROMPT_RULE}`;
}
