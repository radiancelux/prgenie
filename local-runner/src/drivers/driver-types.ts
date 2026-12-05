import type { ChildProcess } from "node:child_process";
import { access } from "node:fs/promises";
import { cursorAgentOnPath } from "../cursor-agent-cli.js";
import type { DriverEntry, OpenAiCompatibleSettings } from "../settings.js";

export interface AgentDriverRunOptions {
  cwd: string;
  prompt: string;
  model: string;
  logPath: string;
  dryRun?: boolean;
  outputFormat?: "stream-json" | "text";
  signal?: AbortSignal;
  driver: DriverEntry;
  openAiCompatible?: OpenAiCompatibleSettings;
}

export interface AgentDriverRunResult {
  code: number;
  output: string;
}

export interface AgentDriverHandle {
  kill(): void;
  /** Root agent child pid while the driver process is running. */
  agentPid?: () => number | null;
}

export interface AgentDriver {
  readonly id: string;
  start(
    opts: AgentDriverRunOptions,
    hooks: {
      onLine: (line: string) => void;
      appendLog: (text: string) => Promise<void>;
    },
  ): Promise<{ result: Promise<AgentDriverRunResult>; handle: AgentDriverHandle }>;
  steer?(prompt: string, hooks: { appendLog: (text: string) => Promise<void> }): void;
}

/**
 * Kill handle for a spawned CLI: SIGTERM first, then SIGKILL if the child is still alive after
 * `graceMs` (agents that trap SIGTERM would otherwise hang the stage forever).
 */
export function escalatingKill(
  getChild: () => ChildProcess | null,
  graceMs: number,
): AgentDriverHandle {
  let escalation: NodeJS.Timeout | null = null;
  return {
    kill() {
      const child = getChild();
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      if (escalation) return;
      escalation = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, graceMs);
      escalation.unref();
      child.once("exit", () => {
        if (escalation) clearTimeout(escalation);
      });
    },
  };
}

export async function binaryOnPath(binary: string): Promise<boolean> {
  const name = binary.trim();
  if (!name) return false;
  if (name === "cursor-agent" || name === "agent") {
    return cursorAgentOnPath({ name });
  }
  if (name.includes("/") || name.includes("\\")) {
    try {
      await access(name);
      return true;
    } catch {
      return false;
    }
  }
  const delimiter = process.platform === "win32" ? ";" : ":";
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    try {
      await access(`${dir}/${name}`);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}
