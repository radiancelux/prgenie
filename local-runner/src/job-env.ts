import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-job environment overlay (#274). Jobs can run in parallel (inline or in detached workers),
 * so per-job credentials must never be written into the shared `process.env`. Everything a job
 * spawns (runner gh/git calls and agent processes) reads its env through {@link jobProcessEnv},
 * which merges the overlay of the job whose async context is running.
 */
export type JobEnvContext = {
  /** Extra env vars for every child process spawned on behalf of this job. */
  env: Readonly<Record<string, string>>;
  /** gh account the overlay authenticates as (display only; never a token). */
  ghAccount?: string;
  /** Called after each agent stage (e.g. restore a global gh account an agent switched). */
  afterAgentStage?: () => Promise<void>;
};

const storage = new AsyncLocalStorage<JobEnvContext>();

export function runWithJobEnv<T>(ctx: JobEnvContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

export function currentJobEnv(): JobEnvContext | undefined {
  return storage.getStore();
}

/** `base` plus the running job's overlay; returns `base` itself when no job context is active. */
export function jobProcessEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const ctx = storage.getStore();
  if (!ctx) return base;
  return { ...base, ...ctx.env };
}

export async function runAfterAgentStageHook(): Promise<void> {
  const hook = storage.getStore()?.afterAgentStage;
  if (!hook) return;
  try {
    await hook();
  } catch {
    // best-effort backstop; never fail the stage over it
  }
}
