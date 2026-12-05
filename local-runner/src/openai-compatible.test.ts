import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { AgentRunner } from "./agent.js";
import { getAgentDriverForEntry } from "./drivers/built-in.js";
import { parseUsageFromStreamJsonLine, splitTokenUsageFromLogContent } from "./usage.js";
import { budgetExhausted } from "./token-budget.js";
import type { JobRecord } from "./types.js";
import {
  withEndpointConcurrency,
  resetEndpointConcurrencyQueues,
} from "./openai-compatible-queue.js";
import { probeOpenAiCompatible } from "./openai-compatible-connection.js";
import { slimPromptForContext, OpenAiContextOverflowError } from "./openai-compatible-context.js";
import { runAgentWithOptionalOpenAiFallback } from "./agent-stage-execute.js";
import { driverIdForActiveStage, validateJobDriverRouting } from "./job-drivers.js";
import { loadSettings } from "./settings.js";
import { DEFAULT_OPENAI_COMPATIBLE } from "./settings.js";
import { cloudFallbackModelForStage, resolveStageModelsForJob } from "./job-models.js";

describe("openai-compatible driver (#299)", () => {
  beforeEach(() => resetEndpointConcurrencyQueues());

  it("resolves implementation by driver kind for user-defined ids", () => {
    const driver = getAgentDriverForEntry({
      id: "home-llama",
      kind: "openai-compatible",
      endpoint: "http://127.0.0.1:8080/v1",
    });
    assert.ok(driver);
    assert.equal(driver.id, "openai-compatible");
  });

  it("streams chunks through onLine", async () => {
    const lines: string[] = [];
    const body = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const fetchImpl = async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(body));
            c.close();
          },
        }),
        { status: 200 },
      );

    const orig = globalThis.fetch;
    globalThis.fetch = fetchImpl as typeof fetch;
    try {
      const runner = new AgentRunner();
      const logPath = path.join(os.tmpdir(), `oa-log-${Date.now()}.log`);
      await writeFile(logPath, "");
      runner.on("line", (l) => lines.push(l));
      const driver = getAgentDriverForEntry({
        id: "openai-compatible",
        kind: "openai-compatible",
        endpoint: "http://127.0.0.1:8080",
      });
      assert.ok(driver);
      const { result } = await driver.start(
        {
          cwd: process.cwd(),
          prompt: "review this",
          model: "test-model",
          logPath,
          driver: {
            id: "openai-compatible",
            kind: "openai-compatible",
            endpoint: "http://127.0.0.1:8080",
          },
          openAiCompatible: DEFAULT_OPENAI_COMPATIBLE,
        },
        {
          onLine: (l) => lines.push(l),
          appendLog: async () => undefined,
        },
      );
      const out = await result;
      assert.equal(out.code, 0);
      assert.ok(lines.some((l) => l.includes("data:")));
      assert.match(out.output, /hi/);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("parses local usage separately for token budget", () => {
    const line = JSON.stringify({
      type: "result",
      local: true,
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    const parsed = parseUsageFromStreamJsonLine(line);
    assert.equal(parsed?.local, true);
    const split = splitTokenUsageFromLogContent(`${line}\n`);
    assert.ok(split);
    assert.equal(split.cloud.total, 0);
    assert.equal(split.local.total, 150);
    const job = {
      tokenUsage: split.cloud,
      tokenBudget: 100,
    } as JobRecord;
    assert.equal(budgetExhausted(job), false);
    job.tokenUsage = { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, total: 100 };
    assert.equal(budgetExhausted(job), true);
  });

  it("serializes concurrent calls to the same endpoint", async () => {
    const order: number[] = [];
    await Promise.all([
      withEndpointConcurrency("http://127.0.0.1:1/v1", 1, async () => {
        order.push(1);
        await new Promise((r) => setTimeout(r, 30));
        order.push(2);
      }),
      withEndpointConcurrency("http://127.0.0.1:1/v1", 1, async () => {
        order.push(3);
      }),
    ]);
    assert.deepEqual(order, [1, 2, 3]);
  });

  it("fails context overflow after slim with clear error", () => {
    const huge = "x".repeat(200_000);
    const slim = slimPromptForContext(huge, 1000);
    assert.ok(slim.length < huge.length);
    const err = new OpenAiContextOverflowError(20_000, 1000);
    assert.match(err.message, /context limit/);
  });

  it("test-connection reports latency without api key in result", async () => {
    let seenAuth: string | undefined;
    const fetchImpl = async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/models")) {
        seenAuth = (init?.headers as Record<string, string>)?.Authorization;
        return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          usage: { prompt_tokens: 2, completion_tokens: 4 },
          choices: [{ message: { content: "ok" } }],
        }),
        { status: 200 },
      );
    };
    const result = await probeOpenAiCompatible(
      { endpoint: "http://127.0.0.1:19999", apiKey: "secret-key", model: "m1" },
      fetchImpl as typeof fetch,
    );
    assert.equal(result.ok, true);
    assert.equal(seenAuth, "Bearer secret-key");
    assert.equal(result.tokensPerSecond != null || result.chatLatencyMs != null, true);
    assert.doesNotMatch(JSON.stringify(result), /secret-key/);
  });

  it("validates user driver id at job start", async () => {
    const dataDir = path.join(os.tmpdir(), `oa-set-${Date.now()}`);
    await mkdir(dataDir, { recursive: true });
    const settings = await loadSettings(dataDir);
    settings.drivers = [
      ...settings.drivers,
      {
        id: "home-llama",
        kind: "openai-compatible",
        endpoint: "http://127.0.0.1:8080/v1",
      },
    ];
    validateJobDriverRouting(settings, {
      driver: "cursor-agent",
      stageDrivers: { review: "home-llama" },
      stageModels: { review: "local-model" },
    });
    assert.throws(
      () =>
        validateJobDriverRouting(settings, {
          driver: "cursor-agent",
          stageDrivers: { review: "openai-compatible" },
        }),
      /no endpoint/,
    );
  });

  it("routes review driver separately from build", async () => {
    const dataDir = path.join(os.tmpdir(), `oa-job-${Date.now()}`);
    await mkdir(dataDir, { recursive: true });
    const settings = await loadSettings(dataDir);
    const job = {
      driverId: "cursor-agent",
      reviewRound: 1,
      stageDrivers: { review: "openai-compatible", build: "cursor-agent" },
    } as JobRecord;
    assert.equal(driverIdForActiveStage(job, settings, "reviewing"), "openai-compatible");
    assert.equal(driverIdForActiveStage(job, settings, "building"), "cursor-agent");
  });

  it("fallback re-runs on cloud driver when onError is fallback", async () => {
    const calls: string[] = [];
    const runner = {
      async run(opts: { driverId: string }) {
        calls.push(opts.driverId);
        if (opts.driverId === "openai-compatible") throw new Error("down");
        return { code: 0, output: "ok" };
      },
    } as unknown as AgentRunner;
    const fbDir = path.join(os.tmpdir(), `oa-fb-${Date.now()}`);
    await mkdir(fbDir, { recursive: true });
    const settings = await loadSettings(fbDir);
    const job = { driverId: "cursor-agent" } as JobRecord;
    const out = await runAgentWithOptionalOpenAiFallback(
      runner,
      {
        driverId: "openai-compatible",
        driverEntry: {
          id: "openai-compatible",
          kind: "openai-compatible",
          endpoint: "http://127.0.0.1:8080",
        },
        cwd: ".",
        prompt: "p",
        model: "m",
        logPath: "/tmp/x",
      },
      settings,
      job,
      "reviewing",
      async () => undefined,
    );
    assert.deepEqual(calls, ["openai-compatible", "cursor-agent"]);
    assert.equal(out.code, 0);
  });

  it("fallback switches to the cloud stage model, never the local model id", async () => {
    const seen: Array<{ driverId: string; model: string }> = [];
    const runner = {
      async run(opts: { driverId: string; model: string }) {
        seen.push({ driverId: opts.driverId, model: opts.model });
        if (opts.driverId === "openai-compatible") throw new Error("down");
        return { code: 0, output: "ok" };
      },
    } as unknown as AgentRunner;
    const fbDir = path.join(os.tmpdir(), `oa-fb-model-${Date.now()}`);
    await mkdir(fbDir, { recursive: true });
    const settings = await loadSettings(fbDir);
    settings.defaultModel = "composer-2.5";
    settings.stageModels = { ...settings.stageModels, review: "composer-2.5" };
    const job = {
      driverId: "cursor-agent",
      reviewRound: 1,
      model: "composer-2.5",
      stageModels: { build: "composer-2.5", review: "humphreysAI-coder", fix: "composer-2.5" },
    } as JobRecord;
    assert.equal(
      cloudFallbackModelForStage(settings, job, "reviewing", "humphreysAI-coder", "cursor-agent"),
      "composer-2.5",
    );
    const out = await runAgentWithOptionalOpenAiFallback(
      runner,
      {
        driverId: "openai-compatible",
        driverEntry: {
          id: "openai-compatible",
          kind: "openai-compatible",
          endpoint: "http://127.0.0.1:19999/v1",
        },
        cwd: ".",
        prompt: "p",
        model: "humphreysAI-coder",
        logPath: "/tmp/x",
      },
      settings,
      job,
      "reviewing",
      async () => undefined,
    );
    assert.equal(out.code, 0);
    assert.deepEqual(seen, [
      { driverId: "openai-compatible", model: "humphreysAI-coder" },
      { driverId: "cursor-agent", model: "composer-2.5" },
    ]);
  });

  it("fallback uses auto when no cloud stage model is configured and the cloud driver supports it", async () => {
    const settings = await loadSettings(path.join(os.tmpdir(), `oa-fb-auto-${Date.now()}`));
    const job = { driverId: "cursor-agent", reviewRound: 1, model: "local-id" } as JobRecord;
    assert.equal(
      cloudFallbackModelForStage(settings, job, "reviewing", "local-id", "cursor-agent"),
      "auto",
    );
  });

  it("validateJobDriverRouting resolves settings-default auto when rereview/fix are routed to openai-compatible", async () => {
    const dataDir = path.join(os.tmpdir(), `oa-auto-settings-${Date.now()}`);
    await mkdir(dataDir, { recursive: true });
    const settings = await loadSettings(dataDir);
    settings.drivers = settings.drivers.map((d) =>
      d.id === "openai-compatible" ? { ...d, endpoint: "http://127.0.0.1:8080/v1" } : d,
    );
    settings.stageDrivers = {
      ...settings.stageDrivers,
      rereview: "openai-compatible",
      fix: "openai-compatible",
    };
    // Default settings.stageModels.rereview/fix are "auto". Must not throw; job creation resolves them.
    validateJobDriverRouting(settings, { driver: "cursor-agent" });
    const resolved = resolveStageModelsForJob(
      {
        host: "127.0.0.1",
        port: 9473,
        token: "t",
        dataDir,
        notifyEmail: null,
        resendApiKey: null,
        defaultModel: "composer-2.5",
        dryRun: true,
        defaultCodeRepoPath: null,
      },
      settings,
      { repoPath: "/r", branch: "b", promptFile: "/p" },
      "cursor-agent",
    );
    assert.equal(resolved.review, "composer-2.5");
    assert.equal(resolved.rereview, "composer-2.5");
    assert.equal(resolved.fix, "composer-2.5");
    assert.notEqual(resolved.rereview, "auto");
    assert.notEqual(resolved.fix, "auto");
  });

  it("validateJobDriverRouting still rejects an explicit auto model on an openai-compatible stage", async () => {
    const dataDir = path.join(os.tmpdir(), `oa-auto-explicit-${Date.now()}`);
    await mkdir(dataDir, { recursive: true });
    const settings = await loadSettings(dataDir);
    settings.drivers = settings.drivers.map((d) =>
      d.id === "openai-compatible" ? { ...d, endpoint: "http://127.0.0.1:8080/v1" } : d,
    );
    assert.throws(
      () =>
        validateJobDriverRouting(settings, {
          driver: "cursor-agent",
          stageDrivers: { rereview: "openai-compatible" },
          stageModels: { rereview: "auto" },
        }),
      /auto.*is not supported for driver openai-compatible/,
    );
  });
});
