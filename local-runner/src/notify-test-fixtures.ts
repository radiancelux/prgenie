/** Shared fixtures for the #277 notify tests (not a test file itself). */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RunnerConfig } from "./config.js";
import { jobLogFile } from "./paths.js";
import type { JobRecord, JobStage } from "./types.js";

export function notifyTestConfig(dataDir: string, extra: Partial<RunnerConfig> = {}): RunnerConfig {
  return {
    host: "127.0.0.1",
    port: 9473,
    token: "t",
    dataDir,
    notifyEmail: null,
    resendApiKey: null,
    defaultModel: "composer-2.5",
    dryRun: false,
    defaultCodeRepoPath: null,
    ...extra,
  };
}

export async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lr-notify-"));
  await mkdir(path.join(dir, "logs"), { recursive: true });
  return dir;
}

export async function makeJob(
  dataDir: string,
  id: string,
  stage: JobStage,
  overrides: Partial<JobRecord> = {},
): Promise<JobRecord> {
  await writeFile(jobLogFile(dataDir, id), "", "utf8").catch(() => undefined);
  const now = new Date().toISOString();
  return {
    id,
    createdAt: now,
    updatedAt: now,
    input: { repoPath: "/repo", branch: "feat/x", promptFile: "/p" },
    stage,
    reviewRound: 3,
    maxRounds: 3,
    model: "m",
    driverId: "cursor-agent",
    worktreePath: null,
    repoSlug: "o-r",
    prUrl: "https://github.com/southline-tech/genuine-flutter/pull/34",
    prNumber: 34,
    prIsDraft: false,
    approveHeadSha: null,
    readyPromotedAt: null,
    linearIssue: null,
    ticketUrl: null,
    title: "Fix the flutter",
    tokenUsage: null,
    ciStatus: null,
    lastVerdict: "CHANGES",
    error: null,
    logPath: jobLogFile(dataDir, id),
    steerQueue: [],
    stopRequested: false,
    dryRun: false,
    archivedAt: null,
    stageSeq: 5,
    stageChangedAt: now,
    ...overrides,
  } as JobRecord;
}

export type Captured = { url: string; headers: Record<string, string>; body: string };

/** Fake fetch: `responses` are consumed in order (last one repeats); Error = network failure. */
export function fakeFetch(
  responses: (number | Error | { status: number; headers?: Record<string, string> })[],
) {
  const calls: Captured[] = [];
  let i = 0;
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const r = responses[Math.min(i, responses.length - 1)];
    i += 1;
    calls.push({
      url: String(url),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: String(init?.body ?? ""),
    });
    if (r instanceof Error) throw r;
    const spec = typeof r === "number" ? { status: r } : r;
    return new Response(spec.status === 204 ? null : "resp", {
      status: spec.status,
      headers: spec.headers,
    });
  }) as typeof fetch;
  return { impl, calls };
}
