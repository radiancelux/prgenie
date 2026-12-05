import type {
  AgentDriver,
  AgentDriverHandle,
  AgentDriverRunOptions,
  AgentDriverRunResult,
} from "./driver-types.js";
import type { OpenAiCompatibleSettings } from "../settings.js";
import {
  openAiChatCompletionsUrl,
  normalizeOpenAiCompatibleBase,
} from "../openai-compatible-endpoint.js";
import { withEndpointConcurrency } from "../openai-compatible-queue.js";
import {
  assertPromptFitsContext,
  estimatePromptTokens,
  slimPromptForContext,
} from "../openai-compatible-context.js";

const FIRST_BYTE_MS = 300_000;
const OVERALL_MS = 3_600_000;

export class OpenAiCompatibleRequestError extends Error {
  readonly status: number | null;
  readonly kind: string;

  constructor(kind: string, message: string, status: number | null = null) {
    super(message);
    this.name = "OpenAiCompatibleRequestError";
    this.kind = kind;
    this.status = status;
  }
}

function defaultOpenAiSettings(): OpenAiCompatibleSettings {
  return { onError: "fallback", maxConcurrent: 1, contextLimit: 16_384 };
}

function authHeaders(apiKey: string | null | undefined): Record<string, string> {
  const headers: Record<string, string> = { Accept: "text/event-stream, application/json" };
  const key = apiKey?.trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

function usageLogLine(usage: Record<string, unknown>): string {
  return JSON.stringify({
    type: "result",
    local: true,
    cost: 0,
    usage: {
      input_tokens: usage.prompt_tokens ?? usage.input_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? usage.output_tokens ?? 0,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
    },
  });
}

async function readSseChat(
  res: Response,
  hooks: { onLine: (line: string) => void; appendLog: (text: string) => Promise<void> },
  signal?: AbortSignal,
): Promise<{ text: string; usage: Record<string, unknown> | null }> {
  if (!res.body) {
    throw new OpenAiCompatibleRequestError("http", "empty response body", res.status);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let text = "";
  let usage: Record<string, unknown> | null = null;
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split(/\n/);
      buf = parts.pop() ?? "";
      for (const line of parts) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        hooks.onLine(trimmed);
        await hooks.appendLog(`${trimmed}\n`);
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }
        const choices = chunk.choices;
        if (Array.isArray(choices) && choices[0] && typeof choices[0] === "object") {
          const delta = (choices[0] as { delta?: { content?: string } }).delta;
          const content = delta?.content;
          if (content) text += content;
        }
        if (chunk.usage && typeof chunk.usage === "object") {
          usage = chunk.usage as Record<string, unknown>;
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  return { text, usage };
}

export const openAiCompatibleDriver: AgentDriver = {
  id: "openai-compatible",
  async start(opts, hooks) {
    const settings = opts.openAiCompatible ?? defaultOpenAiSettings();
    const endpointRaw = opts.driver.endpoint?.trim();
    if (!endpointRaw) {
      throw new OpenAiCompatibleRequestError(
        "config",
        "OpenAI-compatible driver endpoint is not set",
      );
    }
    const base = normalizeOpenAiCompatibleBase(endpointRaw);
    const url = openAiChatCompletionsUrl(base);

    let prompt = opts.prompt;
    let slimmed = false;
    if (estimateOverLimit(prompt, settings.contextLimit)) {
      prompt = slimPromptForContext(prompt, settings.contextLimit);
      slimmed = true;
    }
    assertPromptFitsContext(prompt, settings.contextLimit, slimmed);

    await hooks.appendLog(
      `\n--- agent (${opts.driver.id}, ${opts.model}, openai-compatible @ ${base}) ---\n`,
    );

    if (opts.dryRun) {
      const fake = `[dry-run] openai-compatible chat in ${opts.cwd}\n${prompt.slice(0, 200)}...\n`;
      await hooks.appendLog(fake);
      hooks.onLine(fake);
      return {
        handle: { kill: () => undefined },
        result: Promise.resolve({ code: 0, output: fake }),
      };
    }

    let abortController: AbortController | null = null;
    const handle: AgentDriverHandle = {
      kill: () => abortController?.abort(),
    };

    const result = withEndpointConcurrency(base, settings.maxConcurrent, async () => {
      abortController = new AbortController();
      const linked = opts.signal;
      if (linked?.aborted) abortController.abort();
      else linked?.addEventListener("abort", () => abortController?.abort(), { once: true });

      const timeout = AbortSignal.timeout(OVERALL_MS);
      const signal = AbortSignal.any([abortController.signal, timeout]);

      const t0 = Date.now();
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { ...authHeaders(opts.driver.apiKey), "Content-Type": "application/json" },
          body: JSON.stringify({
            model: opts.model,
            stream: true,
            stream_options: { include_usage: true },
            messages: [{ role: "user", content: prompt }],
          }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(FIRST_BYTE_MS)]),
        });
      } catch (err) {
        const kind = err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network";
        throw new OpenAiCompatibleRequestError(
          kind,
          err instanceof Error ? err.message : String(err),
        );
      }

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new OpenAiCompatibleRequestError(
          "http",
          `HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
          res.status,
        );
      }

      const { text, usage } = await readSseChat(res, hooks, abortController.signal);
      if (usage) {
        const line = usageLogLine(usage);
        hooks.onLine(line);
        await hooks.appendLog(`${line}\n`);
      }
      const wall = (Date.now() - t0) / 1000;
      await hooks.appendLog(
        `[openai-compatible] completed in ${wall.toFixed(1)}s (${text.length} chars output)\n`,
      );
      return { code: 0, output: text } satisfies AgentDriverRunResult;
    });

    return { result, handle };
  },
  steer(_prompt, hooks) {
    void hooks.appendLog(
      "[steer] openai-compatible does not support mid-run steer; queued for next step.\n",
    );
  },
};

function estimateOverLimit(prompt: string, limit: number): boolean {
  return estimatePromptTokens(prompt) > limit;
}
