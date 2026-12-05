import {
  normalizeOpenAiCompatibleBase,
  openAiChatCompletionsUrl,
  openAiModelsUrl,
} from "./openai-compatible-endpoint.js";

export type OpenAiTestConnectionInput = {
  endpoint: string;
  apiKey?: string | null;
  model?: string | null;
};

export type OpenAiTestConnectionResult = {
  ok: boolean;
  modelsUrl: string;
  modelsStatus: number;
  modelIds: string[];
  modelsLatencyMs: number;
  chatStatus: number | null;
  chatModel: string | null;
  chatLatencyMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  tokensPerSecond: number | null;
  error: string | null;
};

function authHeaders(apiKey: string | null | undefined): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const key = apiKey?.trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

export type FetchFn = typeof fetch;

export async function probeOpenAiCompatible(
  input: OpenAiTestConnectionInput,
  fetchImpl: FetchFn = fetch,
): Promise<OpenAiTestConnectionResult> {
  const base = normalizeOpenAiCompatibleBase(input.endpoint);
  if (!base) {
    return {
      ok: false,
      modelsUrl: "",
      modelsStatus: 0,
      modelIds: [],
      modelsLatencyMs: 0,
      chatStatus: null,
      chatModel: null,
      chatLatencyMs: null,
      promptTokens: null,
      completionTokens: null,
      tokensPerSecond: null,
      error: "endpoint is required",
    };
  }
  const modelsUrl = openAiModelsUrl(base);
  const t0 = Date.now();
  let modelsStatus = 0;
  let modelIds: string[] = [];
  try {
    const res = await fetchImpl(modelsUrl, {
      method: "GET",
      headers: authHeaders(input.apiKey),
      signal: AbortSignal.timeout(120_000),
    });
    modelsStatus = res.status;
    const body = (await res.json().catch(() => null)) as {
      data?: Array<{ id?: string }>;
    } | null;
    modelIds = (body?.data ?? []).map((m) => m.id).filter((id): id is string => !!id);
    if (!res.ok) {
      return {
        ok: false,
        modelsUrl,
        modelsStatus,
        modelIds,
        modelsLatencyMs: Date.now() - t0,
        chatStatus: null,
        chatModel: null,
        chatLatencyMs: null,
        promptTokens: null,
        completionTokens: null,
        tokensPerSecond: null,
        error: `GET /models returned HTTP ${res.status}`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      modelsUrl,
      modelsStatus,
      modelIds,
      modelsLatencyMs: Date.now() - t0,
      chatStatus: null,
      chatModel: null,
      chatLatencyMs: null,
      promptTokens: null,
      completionTokens: null,
      tokensPerSecond: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const chatModel = input.model?.trim() || modelIds[0] || "default";
  const chatUrl = openAiChatCompletionsUrl(base);
  const t1 = Date.now();
  try {
    const res = await fetchImpl(chatUrl, {
      method: "POST",
      headers: { ...authHeaders(input.apiKey), "Content-Type": "application/json" },
      body: JSON.stringify({
        model: chatModel,
        stream: false,
        max_tokens: 8,
        messages: [{ role: "user", content: "Reply with ok." }],
      }),
      signal: AbortSignal.timeout(180_000),
    });
    const chatLatencyMs = Date.now() - t1;
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const usage =
      data?.usage && typeof data.usage === "object"
        ? (data.usage as Record<string, unknown>)
        : null;
    const promptTokens = typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : null;
    const completionTokens =
      typeof usage?.completion_tokens === "number" ? usage.completion_tokens : null;
    const timings =
      data?.timings && typeof data.timings === "object"
        ? (data.timings as Record<string, unknown>)
        : null;
    let tokensPerSecond: number | null = null;
    if (
      typeof timings?.predicted_per_second === "number" &&
      Number.isFinite(timings.predicted_per_second)
    ) {
      tokensPerSecond = timings.predicted_per_second;
    } else if (completionTokens && chatLatencyMs > 0) {
      tokensPerSecond = completionTokens / (chatLatencyMs / 1000);
    }
    if (!res.ok) {
      return {
        ok: false,
        modelsUrl,
        modelsStatus,
        modelIds,
        modelsLatencyMs: Date.now() - t0,
        chatStatus: res.status,
        chatModel,
        chatLatencyMs,
        promptTokens,
        completionTokens,
        tokensPerSecond,
        error: `chat completion returned HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      modelsUrl,
      modelsStatus,
      modelIds,
      modelsLatencyMs: Date.now() - t0,
      chatStatus: res.status,
      chatModel,
      chatLatencyMs,
      promptTokens,
      completionTokens,
      tokensPerSecond,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      modelsUrl,
      modelsStatus,
      modelIds,
      modelsLatencyMs: Date.now() - t0,
      chatStatus: null,
      chatModel,
      chatLatencyMs: Date.now() - t1,
      promptTokens: null,
      completionTokens: null,
      tokensPerSecond: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Redact secrets from a probe result for logs/API. */
export function publicTestConnectionResult(
  r: OpenAiTestConnectionResult,
): OpenAiTestConnectionResult {
  return { ...r };
}
