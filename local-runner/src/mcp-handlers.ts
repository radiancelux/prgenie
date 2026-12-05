import type { RunnerEngine } from "./engine.js";
import { enrichJobPublicView } from "./job-api-view.js";
import { handleTestNotify } from "./notify-http.js";
import { loadSettings, saveSettings, toPublicSettings } from "./settings.js";
import {
  normalizeContinueJobArgs,
  normalizeStartJobArgs,
  parseSettingsPatch,
} from "./settings-validation.js";

type Json = Record<string, unknown>;

export const RUNNER_MCP_TOOLS = [
  {
    name: "start_job",
    description:
      "Start a local CLI runner job (implement → PR → review → fix loop). Pass notify to get a webhook POST when the job needs attention or finishes (round-cap checkpoint, token budget checkpoint, failed, stuck/watchdog, interrupted, stopped, approved) instead of polling; the round cap is a checkpoint that waits for continue_job (or auto-continues under checkpointPolicy auto).",
    inputSchema: {
      type: "object",
      properties: {
        repoPath: { type: "string" },
        remote: { type: "string" },
        branch: { type: "string" },
        promptFile: { type: "string" },
        reviewPromptFile: { type: "string" },
        fixPromptFile: { type: "string" },
        maxRounds: { type: "number" },
        model: {
          type: "string",
          description: "Model for every stage (legacy); a stageModels entry wins for its stage",
        },
        stageModels: {
          type: "object",
          description:
            "Per-stage models; each wins over model, Setup defaults and PRGENIE_RUNNER_MODEL. rereview is review round 2+ and defaults to auto on cursor-agent (other drivers use the review model). Fix defaults to auto on cursor-agent.",
          properties: {
            build: { type: "string" },
            review: { type: "string" },
            rereview: { type: "string" },
            fix: { type: "string" },
            challenger: {
              type: "string",
              description:
                "Adversarial challenger model when interrogateReview is on (#249); should differ from review when possible",
            },
          },
        },
        interrogateReview: {
          type: "boolean",
          description:
            "Run a second challenger review after the primary reviewer (#249). Off by default; adds model cost and latency.",
        },
        arenaImplement: {
          type: "boolean",
          description:
            "Fan out N parallel implement candidates, synthesize one branch (#250). Off by default; multiplies build cost.",
        },
        arenaCandidates: {
          type: "number",
          description:
            "Parallel arena seats when arenaImplement is on (#250); default from settings (2–4).",
        },
        arenaCandidateModels: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional per-candidate build models for arena fan-out (#250); length must not exceed arenaCandidates.",
        },
        stageDrivers: {
          type: "object",
          description:
            "Per-stage agent driver ids (#299). Each wins over the job driver. Use an openai-compatible driver id for local review only when configured in Setup.",
          properties: {
            build: { type: "string" },
            review: { type: "string" },
            rereview: { type: "string" },
            fix: { type: "string" },
            challenger: { type: "string" },
          },
        },
        driver: {
          type: "string",
          description:
            "Default agent driver id for stages without a stageDrivers entry (cursor-agent, claude-code, local-model, openai-compatible, or a custom id)",
        },
        dryRun: { type: "boolean" },
        ticketUrl: {
          type: "string",
          description:
            "Primary ticket URL (optional; when omitted, issue-<n> or ticket-<n> in the branch name may be inferred)",
        },
        ticketUrls: {
          type: "array",
          items: { type: "string" },
          description:
            "Tickets the job covers (http(s) URLs, at most 10); ticketUrl, when set, stays primary",
        },
        linearIssue: {
          type: "string",
          description:
            "Issue id such as ISSUE-42 (optional; branch inference uses issue-<n> / ticket-<n> patterns)",
        },
        jobType: {
          type: "string",
          enum: ["code", "docs", "compute"],
          description:
            "code (default), docs for business/policy Markdown PRs, or compute for long CPU-bound tool runs",
        },
        profile: {
          type: "string",
          enum: ["code", "docs", "compute"],
          description: "Alias for jobType",
        },
        watchdog: {
          type: "object",
          description:
            "Optional per-job watchdog override (inactivityMs, stageCapMs, recoveryAttempts); snapshotted at start. Raise a running job with extend_job_watchdog",
        },
        docsTemplate: {
          type: "string",
          enum: ["marketing", "policy", "research"],
          description: "Built-in docs implementor template (docs jobs)",
        },
        title: {
          type: "string",
          description:
            "Dashboard agent row label (optional; derived from Linear slug, prompt # heading, or branch)",
        },
        base: {
          type: "string",
          description:
            "Base branch for a new branch with no PR yet (e.g. develop). Diffs, merges and scoped CI use it; once a PR exists its GitHub base (baseRefName) wins and is re-read every round. Default: runner default base.",
        },
        expectPr: {
          type: "boolean",
          description:
            "When false, skip PR review and finish approved if build succeeds with no GitHub PR (issues-only). Default true.",
        },
        notify: {
          description:
            'Webhook for this job (overrides the runner default; false disables it). {url, secret?, headers?, events?}. Each event is one JSON POST with Idempotency-Key / X-PRGenie-Delivery = "jobId:event:stageSeq" (dedupe on it), X-PRGenie-Signature "t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + body)>" when secret (16+ chars) is set, retried with backoff for up to 24h, durable across runner restarts. events: changes_remaining (round-cap checkpoint, with per-round findings, files, loop check and a ready continue_job call), budget_exceeded (token budget checkpoint, with usage by stage and round and a ready continue_job call with a raised tokenBudget), failed, stuck, interrupted, stopped, approved (default all). headers: e.g. a receiver sender key; never echoed back. A URL string is accepted as shorthand for {url}.',
          type: "object",
          properties: {
            url: { type: "string" },
            secret: { type: "string" },
            headers: { type: "object", additionalProperties: { type: "string" } },
            events: {
              type: "array",
              items: {
                type: "string",
                enum: [
                  "changes_remaining",
                  "budget_exceeded",
                  "failed",
                  "stuck",
                  "interrupted",
                  "stopped",
                  "approved",
                ],
              },
            },
          },
          required: ["url"],
        },
        callbackUrl: {
          type: "string",
          description: "Shorthand for notify: {url} (do not pass both).",
        },
        checkpointPolicy: {
          description:
            'Round-cap checkpoint for this job: "wait" (default: notify and wait for continue_job, with reminders) or "auto" (notify, then continue with autoExtraRounds more rounds after autoContinueAfterMs unless loop detection flags repeated findings; never past maxTotalRounds). Object: {mode, autoContinueAfterMs, autoExtraRounds, maxTotalRounds, reminderIntervalMs, maxReminders}; the string "wait" or "auto" is shorthand for {mode}.',
          type: "object",
          properties: {
            mode: { type: "string", enum: ["wait", "auto"] },
            autoContinueAfterMs: { type: "number" },
            autoExtraRounds: { type: "number" },
            maxTotalRounds: { type: "number" },
            reminderIntervalMs: { type: "number" },
            maxReminders: { type: "number" },
          },
        },
        tokenBudget: {
          type: "number",
          description:
            "Token budget for the whole job (total tokens incl. cache reads, as on the dashboard; 1000 to 1e10). When spent, the job pauses at the end of the current stage (stage budget_exceeded), sends the budget_exceeded notify event with usage so far, and waits; continue_job with a higher tokenBudget resumes where it paused. Default: runner setting tokenBudget; 0 or null = no budget.",
        },
        scopedReview: {
          type: "boolean",
          description:
            "Scoped review mode: the reviewer splits findings into IN-SCOPE (blocking) and FOLLOW-UPS (outside this PR's scope). Follow-ups are filed (see followUpTarget) and never block: a CHANGES round whose findings are all follow-ups is treated as APPROVE. Default from runner settings (off).",
        },
        reviewOutput: {
          type: "string",
          enum: ["pr", "local"],
          description:
            'Where review output goes. "pr" (default from settings, normally pr): the reviewer posts one PR comment with its verdict. "local": review never writes to GitHub. The verdict and full feedback stay in runner state (roundHistory[].feedback, dashboard), go straight into the fix prompt, and are included in notify payloads (localReview). Nothing is posted by review, interrogate review or scoped-review follow-ups (follow-ups stay local; followUpTarget "issue" is rejected with local). A gh guard refuses write commands for the review agent and the runner flags any comment that appears anyway. The PR, pushes and CI watch work as usual.',
        },
        followUpTarget: {
          type: "string",
          enum: ["issue", "comment"],
          description:
            "Where scoped review files follow-ups: issue = one GitHub issue each plus a PR comment linking them; comment = one PR comment only. Default from runner settings (comment).",
        },
      },
      required: ["branch"],
    },
  },
  {
    name: "list_jobs",
    description:
      "List runner jobs (newest first). Merged PRs drop off the list after about one hour.",
    inputSchema: {
      type: "object",
      properties: {
        includeArchived: {
          type: "boolean",
          description: "Also list archived (removed) jobs; they have archivedAt set",
        },
      },
    },
  },
  {
    name: "get_job",
    description: "Get job status and log tail.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "steer_job",
    description:
      "Queue a follow-up prompt for the next agent step on a running job, or as pending guidance applied on the next continue_job when the job is failed, stuck, interrupted, stopped, or changes_remaining. Approved, archived, and merged jobs are rejected; pass prompt to continue_job instead.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, prompt: { type: "string" } },
      required: ["id", "prompt"],
    },
  },
  {
    name: "stop_job",
    description: "Request job stop (kills in-flight cursor-agent).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "archive_job",
    description:
      "Remove a finished job from the dashboard (moves it under archived/). Rejected while the job is running. Removes the worktree only when clean; otherwise keeps it and returns a warning.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "restore_job",
    description: "Restore an archived job back onto the dashboard.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "continue_job",
    description:
      "Run additional fix→review round(s) on a terminal job (approved, changes_remaining, budget_exceeded, stuck, stopped, failed, or interrupted). A budget_exceeded job resumes exactly where it paused (extraRounds defaults to 0) and needs tokenBudget above the tokens already used (or 0 to remove the budget). extraRounds is cumulative: omit it to add 1 to maxRounds when a PR exists. Pass extraRounds 0 to retry within the existing cap when reviewRound is still below maxRounds. The response includes priorMaxRounds and maxRounds. When the job has no PR yet, re-runs its build stage on the same branch/worktree instead (then opens a PR when ready; extraRounds defaults to 0). For a terminal job, pass prompt here rather than steer_job when the job is approved, archived, or merged.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        prompt: { type: "string" },
        promptFile: { type: "string" },
        extraRounds: {
          type: "number",
          description:
            "Added to maxRounds (cumulative). Default 1 when a PR exists, 0 when resuming a pre-PR build. 0 retries without raising the cap, valid only when reviewRound < maxRounds.",
        },
        model: {
          type: "string",
          description:
            "Optional model override for the resumed stage: fix (default auto), or build on a pre-PR resume",
        },
        tokenBudget: {
          type: "number",
          description:
            "New absolute token budget for the job (0 removes it). Required to resume a budget_exceeded job unless the budget was already raised; the budget_exceeded event includes a suggested value.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "extend_job_watchdog",
    description:
      "Extend a running job's watchdog snapshot: raise stageCapMs (up to 8h) and/or grant one recovery attempt. Recomputes the worker monitor's stage budget.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        stageCapMs: {
          type: "number",
          description:
            "New stage cap in milliseconds (300000–28800000). Must be at least the job's current cap.",
        },
        grantRecovery: {
          type: "boolean",
          description: "When true, add one recovery attempt (maximum 3).",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "test_notify",
    description:
      "Send one test webhook POST (event changes_remaining, test: true) right now and return the HTTP result. Uses url/secret/headers when given, else the runner default webhook from settings. Not queued or retried.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        secret: { type: "string" },
        headers: { type: "object", additionalProperties: { type: "string" } },
      },
    },
  },
  {
    name: "restart_runner",
    description:
      "Graceful runner restart: HTTP server exits so you can rebuild/relaunch; in-flight jobs keep running in detached workers and are re-adopted on the next serve.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "settings",
    description:
      "Read runner settings (no arguments) or patch defaults/drivers/watchdog/webhook/checkpointPolicy, tokenBudget (default per-job token budget; null for none) scopedReview {enabled, followUpTarget: issue|comment} and reviewOutput (pr|local; local keeps review off GitHub) (same fields as PATCH /api/settings).",
    inputSchema: {
      type: "object",
      properties: {
        patch: { type: "object", description: "Optional nested patch object" },
        expectedRevision: { type: "number" },
      },
    },
  },
] as const;

export const RUNNER_MCP_TOOL_NAMES = RUNNER_MCP_TOOLS.map((t) => t.name);

type ToolHandler = (engine: RunnerEngine, args: Json) => Promise<unknown>;

const RUNNER_TOOL_HANDLERS: Record<string, ToolHandler> = {
  start_job: (engine, args) => engine.startJob(args),
  list_jobs: (engine, args) => engine.list({ includeArchived: args.includeArchived === true }),
  get_job: async (engine, args) => {
    const id = String(args.id ?? "");
    const job = await engine.get(id);
    if (!job) throw new Error(`job not found: ${id}`);
    return job;
  },
  steer_job: async (engine, args) => {
    const id = String(args.id ?? "");
    const prompt = String(args.prompt ?? "");
    const job = await engine.steer(id, prompt);
    if (!job) throw new Error(`job not found: ${id}`);
    return enrichJobPublicView(job);
  },
  stop_job: async (engine, args) => {
    const id = String(args.id ?? "");
    const job = await engine.stop(id);
    if (!job) throw new Error(`job not found: ${id}`);
    return enrichJobPublicView(job);
  },
  archive_job: async (engine, args) => {
    const id = String(args.id ?? "");
    const result = await engine.archive(id);
    if (!result.ok) throw new Error(`${result.error}: ${id}`);
    return result;
  },
  restore_job: async (engine, args) => {
    const id = String(args.id ?? "");
    const result = await engine.restore(id);
    if (!result.ok) throw new Error(`${result.error}: ${id}`);
    return { ok: true, id: result.id, stage: result.job.stage };
  },
  continue_job: (engine, args) => engine.continueJob({ ...normalizeContinueJobArgs(args) }),
  extend_job_watchdog: (engine, args) => engine.extendWatchdog(args),
  restart_runner: async (engine) => engine.prepareRestart(),
  test_notify: async (engine, args) => {
    const reply = await handleTestNotify(engine.config, args);
    if (reply.status >= 400) throw new Error(String((reply.body as { error?: string }).error));
    return reply.body;
  },
  settings: async (engine, args) => {
    const dataDir = engine.config.dataDir;
    const hasPatch =
      args.patch !== undefined && args.patch !== null && typeof args.patch === "object";
    const topLevelKeys = Object.keys(args).filter((k) => k !== "patch");
    if (!hasPatch && topLevelKeys.length === 0) {
      return toPublicSettings(engine.config, await loadSettings(dataDir));
    }
    const patch = parseSettingsPatch((hasPatch ? (args.patch as Json) : args) as Json);
    const prior = await loadSettings(dataDir);
    const saved = await saveSettings(dataDir, patch);
    await engine.settingsSaved(prior.maxActiveJobs);
    return toPublicSettings(engine.config, saved);
  },
};

export async function handleRunnerTool(
  engine: RunnerEngine,
  name: string,
  args: Json,
): Promise<unknown> {
  if (!isRunnerTool(name)) throw new Error(`unknown tool: ${name}`);
  return RUNNER_TOOL_HANDLERS[name](engine, args);
}

function isRunnerTool(name: string): boolean {
  return Object.hasOwn(RUNNER_TOOL_HANDLERS, name);
}

export const MCP_PROTOCOL_VERSION = "2024-11-05";

export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const JSONRPC_TOOL_ERROR = -32000;

export type JsonRpcId = string | number | null;

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string };
};

export function jsonRpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function jsonRpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Returns `null` for notifications (no `id`): JSON-RPC 2.0 forbids replying to them.
 * Every other reply carries `jsonrpc: "2.0"` and echoes the request `id`.
 */
export async function handleMcpJsonRpc(
  engine: RunnerEngine,
  msg: unknown,
): Promise<JsonRpcResponse | null> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request");
  }
  const { id, method, params } = msg as { id?: unknown; method?: unknown; params?: unknown };
  if (id === undefined) return null;
  if (typeof id !== "string" && typeof id !== "number") {
    return jsonRpcError(
      null,
      JSONRPC_INVALID_REQUEST,
      "Invalid Request: id must be string or number",
    );
  }
  if (typeof method !== "string") {
    return jsonRpcError(id, JSONRPC_INVALID_REQUEST, "Invalid Request: method must be a string");
  }
  const p = (params && typeof params === "object" ? params : {}) as Json;
  try {
    switch (method) {
      case "initialize":
        return jsonRpcResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "prgenie", version: "0.1.2" },
        });
      case "ping":
        return jsonRpcResult(id, {});
      case "tools/list":
        return jsonRpcResult(id, { tools: RUNNER_MCP_TOOLS });
      case "tools/call": {
        const name = String(p.name ?? "");
        if (!isRunnerTool(name)) {
          return jsonRpcError(id, JSONRPC_INVALID_PARAMS, `unknown tool: ${name}`);
        }
        const toolArgs = (
          p.arguments && typeof p.arguments === "object" ? p.arguments : {}
        ) as Json;
        try {
          const structured = await handleRunnerTool(engine, name, toolArgs);
          return jsonRpcResult(id, {
            content: [{ type: "text", text: JSON.stringify(structured, null, 2) }],
            structuredContent: structured,
          });
        } catch (err) {
          return jsonRpcError(id, JSONRPC_TOOL_ERROR, errorMessage(err));
        }
      }
      default:
        return jsonRpcError(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  } catch (err) {
    return jsonRpcError(id, JSONRPC_INTERNAL_ERROR, errorMessage(err));
  }
}
