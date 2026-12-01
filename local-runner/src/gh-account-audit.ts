import { mkdir, readFile, rename, stat, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import {
  defaultGhExec,
  globalGhConfigDir,
  globalGhEnv,
  listGhAccounts,
  type GhExec,
} from "./gh-identity.js";
import { findRealGh } from "./local-review.js";

/**
 * Who changed the global gh account? (#286)
 *
 * The runner never switches the user's global gh account for its own work: jobs run on per-job
 * `GH_TOKEN` + `GH_CONFIG_DIR`. The only global switch it makes is undoing one that a job's own
 * agent process made. To tell that apart from the user's own `gh auth switch`, agent processes run
 * with a `gh` shim first on PATH that records every `gh auth switch|login|logout` (account name,
 * effective `GH_CONFIG_DIR`, exit code; never tokens) to the job's audit file. When the global
 * account changes and the audit shows no matching global switch by this job, the runner leaves it
 * alone and only logs it.
 */

export const GH_AUDIT_FILE_ENV = "PRGENIE_GH_AUDIT_FILE";

export type GhAuthAuditEvent = {
  at: string;
  sub: "switch" | "login" | "logout";
  /** `-u/--user` value when given (`gh auth switch` without it toggles). */
  user: string | null;
  /** `GH_CONFIG_DIR` the command ran with; null means gh's default (global) config. */
  configDir: string | null;
  status: number;
};

/** Node source of the audit shim (plain JS so a bundler cannot rename anything). */
export function ghAuditScript(realGh: string, nodeBin: string = process.execPath): string {
  // Pin the runner's own node so an agent PATH without node still runs the shim.
  const shebang = nodeBin && !/\s/.test(nodeBin) ? `#!${nodeBin}` : "#!/usr/bin/env node";
  return `${shebang}
// PR Genie gh audit shim: records gh auth switch/login/logout by job agents (#286), then runs gh.
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const argv = process.argv.slice(2);
const res = spawnSync(${JSON.stringify(realGh)}, argv, { stdio: "inherit" });
const status = res.status === null ? 1 : res.status;
try {
  const file = process.env.${GH_AUDIT_FILE_ENV};
  const pos = argv.filter((a) => !a.startsWith("-"));
  if (file && pos[0] === "auth" && ["switch", "login", "logout"].includes(pos[1])) {
    let user = null;
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === "-u" || a === "--user") user = argv[i + 1] || null;
      else if (a.startsWith("--user=")) user = a.slice(7) || null;
    }
    const configDir = (process.env.GH_CONFIG_DIR || "").trim() || null;
    const ev = { at: new Date().toISOString(), sub: pos[1], user, configDir, status };
    fs.appendFileSync(file, JSON.stringify(ev) + "\\n");
  }
} catch (_) {}
process.exit(status);
`;
}

/**
 * Install the shared shim under `<dataDir>/gh-audit/` and return the agent-only env overlay
 * (PATH with the shim first, plus this job's audit file), or null when it cannot apply.
 */
export async function ghAuditEnv(
  dataDir: string,
  jobId: string,
  basePath: string | undefined = process.env.PATH,
): Promise<{ env: Record<string, string>; auditFile: string } | null> {
  if (process.platform === "win32") return null;
  const dir = path.join(dataDir, "gh-audit");
  const realGh = await findRealGh(basePath, dir);
  if (!realGh) return null;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "gh");
  const script = ghAuditScript(realGh);
  const current = await readFile(file, "utf8").catch(() => null);
  if (current !== script) {
    // Jobs share the shim; write-then-rename so a running agent never execs a half-written file.
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, script, { encoding: "utf8", mode: 0o755 });
    await chmod(tmp, 0o755);
    await rename(tmp, file);
  }
  const auditFile = path.join(dir, `${jobId}.jsonl`);
  return {
    auditFile,
    env: { PATH: `${dir}${path.delimiter}${basePath ?? ""}`, [GH_AUDIT_FILE_ENV]: auditFile },
  };
}

/** Audit events appended after `offset` bytes, plus the new offset. */
export async function readGhAuditSince(
  auditFile: string | null,
  offset: number,
): Promise<{ events: GhAuthAuditEvent[]; offset: number }> {
  if (!auditFile) return { events: [], offset };
  const size = await stat(auditFile)
    .then((s) => s.size)
    .catch(() => 0);
  if (size <= offset) return { events: [], offset: size < offset ? 0 : offset };
  const raw = await readFile(auditFile).catch(() => null);
  if (!raw) return { events: [], offset };
  const events: GhAuthAuditEvent[] = [];
  for (const line of raw.subarray(offset).toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as GhAuthAuditEvent);
    } catch {
      // ignore a torn line
    }
  }
  return { events, offset: raw.length };
}

/** Whether an audited command targeted the user's global gh config (vs the job's private one). */
export function isGlobalGhAuditEvent(
  ev: GhAuthAuditEvent,
  globalDir: string = globalGhConfigDir(),
): boolean {
  if (!ev.configDir) return true;
  return path.resolve(ev.configDir) === path.resolve(globalDir);
}

export type GhAccountReconcile =
  | { action: "unchanged" }
  | { action: "restore"; from: string; to: string }
  | { action: "leave"; from: string; to: string; reason: string };

/** Pure decision: undo a global switch only when this job's own process demonstrably made it. */
export function decideGhAccountReconcile(input: {
  previous: string | null;
  current: string | null;
  accounts: string[];
  events: GhAuthAuditEvent[];
  globalDir?: string;
}): GhAccountReconcile {
  const { previous, current } = input;
  if (!previous || !current || previous === current) return { action: "unchanged" };
  const ours = input.events.filter(
    (ev) => ev.status === 0 && isGlobalGhAuditEvent(ev, input.globalDir),
  );
  const last = ours[ours.length - 1];
  if (!last) {
    return {
      action: "leave",
      from: previous,
      to: current,
      reason: "no global gh auth switch by this job's processes was recorded (likely the user)",
    };
  }
  if (last.user && last.user !== current) {
    return {
      action: "leave",
      from: previous,
      to: current,
      reason: `this job switched to ${last.user}, but ${current} is active now (switched again by someone else)`,
    };
  }
  if (!input.accounts.includes(previous)) {
    return {
      action: "leave",
      from: previous,
      to: current,
      reason: `${previous} is no longer logged in`,
    };
  }
  return { action: "restore", from: current, to: previous };
}

/**
 * Stateful backstop for one job: call after each agent stage. Tracks the account it last saw, so a
 * switch the user made earlier (and that the runner left alone) becomes the new baseline.
 */
export function createGhAccountBackstop(opts: {
  startActive: string | null;
  auditFile: string | null;
  log: (line: string) => void | Promise<void>;
  runGh?: GhExec;
  globalDir?: string;
}): () => Promise<void> {
  const runGh = opts.runGh ?? defaultGhExec;
  let previous = opts.startActive;
  let offset = 0;
  return async () => {
    const audit = await readGhAuditSince(opts.auditFile, offset);
    offset = audit.offset;
    const now = await listGhAccounts(runGh);
    const decision = decideGhAccountReconcile({
      previous,
      current: now.active,
      accounts: now.accounts,
      events: audit.events,
      globalDir: opts.globalDir,
    });
    for (const ev of audit.events) {
      if (ev.status === 0 && !isGlobalGhAuditEvent(ev, opts.globalDir)) {
        await opts.log(
          `[runner] note: an agent ran gh auth ${ev.sub} inside the job's private gh config; ` +
            `the global account was not affected (#286)`,
        );
      }
    }
    if (decision.action === "unchanged") return;
    if (decision.action === "leave") {
      await opts.log(
        `[runner] note: global gh active account changed from ${decision.from} to ${decision.to}; ` +
          `leaving it (${decision.reason}). Jobs use their own gh account regardless (#286)`,
      );
      previous = now.active;
      return;
    }
    const res = await runGh(
      ["auth", "switch", "--hostname", "github.com", "-u", decision.to],
      globalGhEnv(),
    );
    await opts.log(
      res.code === 0
        ? `[runner] warning: an agent in this job switched the global gh account to ${decision.from}; restored ${decision.to} (#286)`
        : `[runner] warning: an agent in this job switched the global gh account to ${decision.from}; could not restore ${decision.to}`,
    );
    previous = res.code === 0 ? decision.to : now.active;
  };
}
