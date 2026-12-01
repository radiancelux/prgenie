import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";

/**
 * Agent process-tree cleanup (#290). Agent CLIs start helpers (e.g. `typescript-language-server
 * --stdio`) that outlive the agent and pile up across stages. Each agent stage gets:
 *
 * - POSIX: its own process group (`detached: true`), so the whole group can be signalled.
 * - Linux: a per-run marker env var, so descendants that left the group (setsid) are still found.
 *   Only this user's processes whose environment carries this exact run id are touched.
 * - Windows: a descendant walk from the root pid (parent links + creation time), then taskkill.
 *
 * Unrelated processes never match: they are not in the group and do not carry the run id.
 */

export const AGENT_RUN_ID_ENV = "PRGENIE_AGENT_RUN_ID";

export type AgentTreeSpawn = {
  runId: string;
  startedAtMs: number;
  /** spawn() `detached` option: a new process group on POSIX; never on Windows (new console). */
  detached: boolean;
  env: Record<string, string>;
};

export function agentTreeSpawn(platform: NodeJS.Platform = process.platform): AgentTreeSpawn {
  const runId = randomUUID();
  return {
    runId,
    startedAtMs: Date.now(),
    detached: platform !== "win32",
    env: { [AGENT_RUN_ID_ENV]: runId },
  };
}

export type ProcInfo = { pid: number; ppid: number; startedAtMs: number | null };

/** Descendants of `rootPid` started no earlier than the root (guards against pid reuse). */
export function descendantPids(rootPid: number, procs: ProcInfo[], sinceMs: number): number[] {
  const children = new Map<number, ProcInfo[]>();
  for (const p of procs) {
    if (p.pid === rootPid) continue;
    const list = children.get(p.ppid) ?? [];
    list.push(p);
    children.set(p.ppid, list);
  }
  const out: number[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length) {
    const parent = queue.shift()!;
    for (const c of children.get(parent) ?? []) {
      if (seen.has(c.pid)) continue;
      if (c.startedAtMs != null && c.startedAtMs + 1000 < sinceMs) continue;
      seen.add(c.pid);
      out.push(c.pid);
      queue.push(c.pid);
    }
  }
  return out;
}

/**
 * Linux: pids of this user's processes that belong to one agent run: the environment carries
 * `PRGENIE_AGENT_RUN_ID=<runId>`, or (when `pgid` is given) they are still in the agent's process
 * group, which also catches helpers that cleared their environment.
 */
export function linuxPidsWithRunId(
  runId: string,
  procDir = "/proc",
  pgid?: number | null,
): number[] {
  const needle = `${AGENT_RUN_ID_ENV}=${runId}`;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const out: number[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(procDir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      if (uid != null && statSync(`${procDir}/${name}`).uid !== uid) continue;
      if (pgid && linuxPgrp(`${procDir}/${name}/stat`) === pgid) {
        out.push(pid);
        continue;
      }
      const env = readFileSync(`${procDir}/${name}/environ`, "latin1");
      if (env.split("\0").includes(needle)) out.push(pid);
    } catch {
      // gone, or not ours
    }
  }
  return out;
}

/** Process group id from `/proc/<pid>/stat` (field 5; the comm field may contain spaces). */
function linuxPgrp(statPath: string): number | null {
  const raw = readFileSync(statPath, "latin1");
  const rest = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
  const pgrp = Number(rest[2]);
  return Number.isFinite(pgrp) ? pgrp : null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function groupAlive(pgid: number): boolean {
  return alive(-pgid);
}

function signal(target: number, sig: NodeJS.Signals): void {
  try {
    process.kill(target, sig);
  } catch {
    // already gone
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export type ReapDeps = {
  platform?: NodeJS.Platform;
  findByRunId?: (runId: string, pgid: number | null) => number[];
  windowsProcs?: () => ProcInfo[];
  windowsKill?: (pid: number) => void;
  graceMs?: number;
};

/**
 * Stop whatever is left of one agent stage's process tree. Call after the root agent exited (or on
 * abort). SIGTERM, then SIGKILL after `graceMs` for anything still alive. Returns how many leftover
 * processes it signalled (the group counts each member found by run id; the group itself as one
 * when no run-id scan is available).
 */
export async function reapAgentTree(
  rootPid: number | null | undefined,
  tree: Pick<AgentTreeSpawn, "runId" | "startedAtMs" | "detached">,
  deps: ReapDeps = {},
): Promise<number> {
  const platform = deps.platform ?? process.platform;
  const graceMs = deps.graceMs ?? 2_000;
  if (platform === "win32") {
    if (!rootPid) return 0;
    const procs = (deps.windowsProcs ?? windowsProcessList)();
    const pids = descendantPids(rootPid, procs, tree.startedAtMs);
    if (procs.some((p) => p.pid === rootPid)) pids.unshift(rootPid);
    const kill = deps.windowsKill ?? windowsTaskkill;
    for (const pid of pids) kill(pid);
    return pids.length;
  }
  const pgid = tree.detached && rootPid ? rootPid : null;
  const find =
    deps.findByRunId ??
    (platform === "linux"
      ? (id: string, g: number | null) => linuxPidsWithRunId(id, "/proc", g)
      : () => []);
  const canScan = deps.findByRunId != null || platform === "linux";
  const marked = find(tree.runId, pgid).filter((p) => p !== process.pid);
  // With a run-id scan (Linux), only signal the group when members of this run are still there, so
  // a reused pid's group can never be hit. Without one (macOS), the group is signalled right at
  // agent exit, before its pid could be reused.
  const hasGroup =
    pgid != null && pgid !== process.pid && (!canScan || marked.length > 0) && groupAlive(pgid);
  if (!hasGroup && marked.length === 0) return 0;
  if (hasGroup) signal(-pgid!, "SIGTERM");
  for (const pid of marked) signal(pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    const left = (hasGroup && groupAlive(pgid!)) || marked.some(alive);
    if (!left) break;
    await sleep(100);
  }
  if (hasGroup && groupAlive(pgid!)) signal(-pgid!, "SIGKILL");
  for (const pid of marked) if (alive(pid)) signal(pid, "SIGKILL");
  return Math.max(marked.length, hasGroup ? 1 : 0);
}

/** Windows process list (pid, parent pid, start time) via PowerShell CIM. */
function windowsProcessList(): ProcInfo[] {
  const res = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { '' })\" }",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 },
  );
  if (res.status !== 0 || !res.stdout) return [];
  const out: ProcInfo[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const [a, b, c] = line.trim().split(/\s+/);
    const pid = Number(a);
    const ppid = Number(b);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    const t = c ? Number(c) : NaN;
    out.push({ pid, ppid, startedAtMs: Number.isFinite(t) ? t : null });
  }
  return out;
}

function windowsTaskkill(pid: number): void {
  spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 15_000 });
}

/** Process groups of agent stages still running, for runner shutdown. */
const liveGroups = new Set<number>();
let exitHookInstalled = false;

/** Track a live POSIX agent group so a runner exit does not orphan it (agents are detached now). */
export function trackAgentGroup(pgid: number | null | undefined): () => void {
  if (!pgid || process.platform === "win32") return () => undefined;
  liveGroups.add(pgid);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => {
      for (const g of liveGroups) signal(-g, "SIGTERM");
    });
  }
  return () => {
    liveGroups.delete(pgid);
  };
}
