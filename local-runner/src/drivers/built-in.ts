import { appendFile } from "node:fs/promises";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import type {
  AgentDriver,
  AgentDriverHandle,
  AgentDriverRunOptions,
  AgentDriverRunResult,
} from "./driver-types.js";
import { resolveCursorAgentBinary } from "../cursor-agent-cli.js";
import { planCursorAgentSpawn } from "../agent-prompt-delivery.js";
import { childProcessSpawnOptions } from "../spawn-options.js";
import { jobProcessEnv } from "../job-env.js";
import { binaryOnPath, escalatingKill } from "./driver-types.js";
import { openAiCompatibleDriver } from "./openai-compatible.js";
import type { DriverEntry, DriverKind } from "../settings.js";
import { WATCHDOG_CHILD_GRACE_MS } from "../runner-policy.js";
import { agentTreeSpawn, reapAgentTree, trackAgentGroup } from "../agent-proc-tree.js";

/**
 * Stop the agent's leftover process tree once the root agent exits (#290); resolves with a log line
 * when anything was left behind.
 */
function reapOnExit(
  child: ChildProcess,
  tree: ReturnType<typeof agentTreeSpawn>,
  appendLog: (text: string) => Promise<void>,
): Promise<void> {
  const pid = child.pid ?? null;
  const untrack = trackAgentGroup(tree.detached ? pid : null);
  return new Promise<void>((resolve) => {
    // A spawn failure emits "error" and may never emit "exit".
    child.once("error", () => {
      untrack();
      resolve();
    });
    child.once("exit", () => {
      void reapAgentTree(pid, tree)
        .then(async (n) => {
          if (n > 0) {
            await appendLog(
              `[runner] agent stage ended: stopped ${n} leftover agent process(es) (#290)\n`,
            );
          }
        })
        .catch(() => undefined)
        .finally(() => {
          untrack();
          resolve();
        });
    });
  });
}
import {
  promptIncludesProveItWorksSection,
  STUB_PROVE_EVIDENCE_OUTPUT,
} from "../prove-it-works.js";

async function runSpawnedCli(
  binary: string,
  args: string[],
  opts: AgentDriverRunOptions,
  hooks: { onLine: (line: string) => void; appendLog: (text: string) => Promise<void> },
  outputFormat: "stream-json" | "text",
  stdinText?: string,
): Promise<{ result: Promise<AgentDriverRunResult>; handle: AgentDriverHandle }> {
  let child: ChildProcess | null = null;
  const baseHandle = escalatingKill(() => child, WATCHDOG_CHILD_GRACE_MS);
  const handle: AgentDriverHandle = {
    kill: () => baseHandle.kill(),
    agentPid: () =>
      child && child.exitCode === null && child.signalCode === null ? (child.pid ?? null) : null,
  };

  const result = new Promise<AgentDriverRunResult>((resolve, reject) => {
    const stdinMode = stdinText !== undefined ? "pipe" : "ignore";
    const tree = agentTreeSpawn();
    child = spawn(
      binary,
      args,
      childProcessSpawnOptions({
        cwd: opts.cwd,
        env: { ...jobProcessEnv(), ...tree.env },
        stdio: [stdinMode, "pipe", "pipe"],
        detached: tree.detached,
      }),
    );
    const reaped = reapOnExit(child, tree, hooks.appendLog);
    if (stdinText !== undefined && child.stdin) {
      child.stdin.write(stdinText, "utf8");
      child.stdin.end();
    }

    const onAbort = () => handle.kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    let output = "";

    const handleChunk = async (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      if (outputFormat === "stream-json") {
        for (const line of text.split(/\n/)) {
          if (!line.trim()) continue;
          hooks.onLine(line);
          await hooks.appendLog(`${line}\n`);
        }
      } else {
        for (const line of text.split(/\n/)) {
          if (!line.trim()) continue;
          hooks.onLine(line);
        }
      }
    };

    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", async (d) => {
      const text = d.toString();
      output += text;
      hooks.onLine(text);
      await hooks.appendLog(text);
    });

    child.on("error", (err) => {
      opts.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", async (code) => {
      opts.signal?.removeEventListener("abort", onAbort);
      child = null;
      await reaped;
      if (outputFormat === "text") {
        await hooks.appendLog(output);
        hooks.onLine(output);
      }
      resolve({ code: code ?? 1, output });
    });
  });

  return { result, handle };
}

export const cursorAgentDriver: AgentDriver = {
  id: "cursor-agent",
  async start(opts, hooks) {
    const binary = opts.driver.binary?.trim() || "cursor-agent";
    const isCursorAgentName = binary === "cursor-agent" || binary === "agent";
    const resolved = isCursorAgentName ? resolveCursorAgentBinary({ name: binary }) : null;
    const available = isCursorAgentName ? resolved !== null : await binaryOnPath(binary);
    if (!opts.dryRun && !available) {
      throw new Error(`Driver "${opts.driver.id}": binary not found: ${binary}`);
    }
    const outputFormat = opts.outputFormat ?? "stream-json";
    await hooks.appendLog(`\n--- agent (${opts.driver.id}, ${opts.model}, ${outputFormat}) ---\n`);

    if (opts.dryRun) {
      const fake =
        `[dry-run] ${binary} would run in ${opts.cwd}\n` + `${opts.prompt.slice(0, 200)}...\n`;
      await hooks.appendLog(fake);
      hooks.onLine(fake);
      return {
        handle: { kill: () => undefined },
        result: Promise.resolve({ code: 0, output: fake }),
      };
    }

    const spawnBinary = resolved ?? binary;
    const planned = planCursorAgentSpawn(spawnBinary, opts.model, outputFormat, opts.prompt);
    return runSpawnedCli(planned.command, planned.args, opts, hooks, outputFormat, planned.stdin);
  },
  steer(_prompt, hooks) {
    void hooks.appendLog(
      "[steer] cursor-agent does not support mid-run steer; queued for next step.\n",
    );
  },
};

/** Claude Code CLI adapter — see docs/drivers.md */
export const claudeCodeDriver: AgentDriver = {
  id: "claude-code",
  async start(opts, hooks) {
    const binary = opts.driver.binary?.trim() || "claude";
    if (!opts.dryRun && !(await binaryOnPath(binary))) {
      throw new Error(`Driver "${opts.driver.id}": binary not found: ${binary}`);
    }
    const outputFormat = opts.outputFormat ?? "stream-json";
    await hooks.appendLog(`\n--- agent (${opts.driver.id}, ${opts.model}, ${outputFormat}) ---\n`);

    if (opts.dryRun) {
      const fake = `[dry-run] ${binary} would run in ${opts.cwd}\n`;
      await hooks.appendLog(fake);
      hooks.onLine(fake);
      return {
        handle: { kill: () => undefined },
        result: Promise.resolve({ code: 0, output: fake }),
      };
    }

    const multiline = /[\r\n]/.test(opts.prompt);
    const args = multiline
      ? [
          "-p",
          "--model",
          opts.model,
          "--output-format",
          outputFormat,
          "--dangerously-skip-permissions",
        ]
      : [
          "-p",
          opts.prompt,
          "--model",
          opts.model,
          "--output-format",
          outputFormat,
          "--dangerously-skip-permissions",
        ];
    return runSpawnedCli(
      binary,
      args,
      opts,
      hooks,
      outputFormat,
      multiline ? opts.prompt : undefined,
    );
  },
  steer(_prompt, hooks) {
    void hooks.appendLog(
      "[steer] claude-code does not support mid-run steer; queued for next step.\n",
    );
  },
};

export const localModelDriver: AgentDriver = {
  id: "local-model",
  async start(opts, hooks) {
    const binary = opts.driver.binary?.trim() || "ollama";
    if (!opts.dryRun && !(await binaryOnPath(binary))) {
      throw new Error(`Driver "${opts.driver.id}": binary not found: ${binary}`);
    }
    const endpoint = opts.driver.endpoint?.trim() || "http://127.0.0.1:11434";
    await hooks.appendLog(
      `\n--- agent (${opts.driver.id}, ${opts.model}, text @ ${endpoint}) ---\n`,
    );

    if (opts.dryRun) {
      const fake = `[dry-run] ${binary} run ${opts.model} in ${opts.cwd}\n`;
      await hooks.appendLog(fake);
      hooks.onLine(fake);
      return {
        handle: { kill: () => undefined },
        result: Promise.resolve({ code: 0, output: fake }),
      };
    }

    const env = { ...jobProcessEnv(), OLLAMA_HOST: endpoint.replace(/\/$/, "") };
    const args = ["run", opts.model, opts.prompt];
    let child: ChildProcess | null = null;
    const handle = escalatingKill(() => child, WATCHDOG_CHILD_GRACE_MS);

    const result = new Promise<AgentDriverRunResult>((resolve, reject) => {
      const tree = agentTreeSpawn();
      child = spawn(
        binary,
        args,
        childProcessSpawnOptions({
          cwd: opts.cwd,
          env: { ...env, ...tree.env },
          stdio: ["ignore", "pipe", "pipe"],
          detached: tree.detached,
        }),
      );
      const reaped = reapOnExit(child, tree, hooks.appendLog);
      const onAbort = () => handle.kill();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      let output = "";
      const onData = async (chunk: Buffer) => {
        const text = chunk.toString();
        output += text;
        for (const line of text.split(/\n/)) {
          if (!line.trim()) continue;
          hooks.onLine(line);
          await hooks.appendLog(`${line}\n`);
        }
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.on("error", (err) => {
        opts.signal?.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.on("close", async (code) => {
        opts.signal?.removeEventListener("abort", onAbort);
        child = null;
        await reaped;
        resolve({ code: code ?? 1, output });
      });
    });

    return { result, handle };
  },
  steer(_prompt, hooks) {
    void hooks.appendLog(
      "[steer] local-model does not support mid-run steer; queued for next step.\n",
    );
  },
};

function slowDryRunDelayMs(): number {
  const raw = process.env.PRGENIE_RUNNER_SLOW_MS?.trim();
  const n = raw ? Number(raw) : 0;
  return Number.isFinite(n) && n > 0 ? n : 2_500;
}

/** Test-only driver: dry-run with an async delay so restart tests can observe in-flight workers. */
export const slowDryRunDriver: AgentDriver = {
  id: "slow-dry-run",
  async start(opts, hooks) {
    const delay = slowDryRunDelayMs();
    await hooks.appendLog(
      `\n--- agent (${opts.driver.id}, ${opts.model}, stream-json, slow ${delay}ms) ---\n`,
    );
    let timer: NodeJS.Timeout | null = null;
    const sleep = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, delay);
    });
    opts.signal?.addEventListener(
      "abort",
      () => {
        if (timer) clearTimeout(timer);
      },
      { once: true },
    );
    const handle = {
      kill: () => {
        if (timer) clearTimeout(timer);
      },
    };
    const result = sleep.then(async () => {
      const needsProve = promptIncludesProveItWorksSection(opts.prompt);
      const prove = needsProve ? `\n${STUB_PROVE_EVIDENCE_OUTPUT}` : "";
      const fake =
        `[dry-run] slow agent (${delay}ms) in ${opts.cwd}\n` +
        `${opts.prompt.slice(0, 120)}...\n` +
        prove;
      const agentMessage = needsProve ? STUB_PROVE_EVIDENCE_OUTPUT : "ok";
      await hooks.appendLog(fake);
      hooks.onLine(fake);
      hooks.onLine(`{"type":"result","result":${JSON.stringify(agentMessage)}}\n`);
      return { code: 0, output: fake };
    });
    return { handle, result };
  },
  steer(_prompt, hooks) {
    void hooks.appendLog("[steer] slow-dry-run: queued for next step.\n");
  },
};

const BUILT_IN: Record<string, AgentDriver> = {
  "cursor-agent": cursorAgentDriver,
  "claude-code": claudeCodeDriver,
  "local-model": localModelDriver,
  "openai-compatible": openAiCompatibleDriver,
  "slow-dry-run": slowDryRunDriver,
};

const BY_KIND: Record<string, AgentDriver> = {
  "cursor-agent": cursorAgentDriver,
  "claude-code": claudeCodeDriver,
  "local-model": localModelDriver,
  "openai-compatible": openAiCompatibleDriver,
};

export function driverKindHasImplementation(kind: DriverKind): boolean {
  return kind !== "custom" && kind in BY_KIND;
}

export function builtInDriverEntry(id: string): DriverEntry | null {
  if (!BUILT_IN[id]) return null;
  const kind = (id in BY_KIND ? id : "custom") as DriverKind;
  return { id, kind };
}

export function getAgentDriverForEntry(entry: DriverEntry): AgentDriver | null {
  // Prefer id so test-only / alias built-ins (slow-dry-run) work even when kind is "custom".
  if (BUILT_IN[entry.id]) return BUILT_IN[entry.id];
  if (entry.kind === "custom") return null;
  return BY_KIND[entry.kind] ?? null;
}

/** @deprecated Prefer {@link getAgentDriverForEntry} — ids may be user-defined (#299). */
export function getAgentDriver(driverId: string): AgentDriver | null {
  return BUILT_IN[driverId] ?? null;
}

export function listBuiltInDriverIds(): string[] {
  return Object.keys(BUILT_IN);
}

export function listDriverKindsWithImplementation(): DriverKind[] {
  return Object.keys(BY_KIND) as DriverKind[];
}
