import { findDriverEntry, loadSettings, type RunnerSettings } from "./settings.js";
import {
  probeOpenAiCompatible,
  type OpenAiTestConnectionResult,
} from "./openai-compatible-connection.js";

export async function runDriverTestConnection(
  settings: RunnerSettings,
  body: Record<string, unknown>,
): Promise<OpenAiTestConnectionResult> {
  const driverId = typeof body.driverId === "string" ? body.driverId.trim() : "";
  if (driverId) {
    const entry = findDriverEntry(settings, driverId);
    if (!entry) {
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
        error: `Unknown driver: ${driverId}`,
      };
    }
    if (entry.kind !== "openai-compatible") {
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
        error: `Driver ${driverId} is not openai-compatible`,
      };
    }
    return probeOpenAiCompatible({
      endpoint: entry.endpoint ?? "",
      apiKey: entry.apiKey,
      model: typeof body.model === "string" ? body.model : null,
    });
  }
  const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
  const apiKey = typeof body.apiKey === "string" ? body.apiKey : null;
  const model = typeof body.model === "string" ? body.model : null;
  return probeOpenAiCompatible({ endpoint, apiKey, model });
}

export async function runDriverTestConnectionForDataDir(
  dataDir: string,
  body: Record<string, unknown>,
): Promise<OpenAiTestConnectionResult> {
  const settings = await loadSettings(dataDir);
  return runDriverTestConnection(settings, body);
}
