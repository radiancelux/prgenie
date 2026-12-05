/** Normalize base URL: trim, strip trailing slash, ensure a single `/v1` suffix. */
export function normalizeOpenAiCompatibleBase(endpoint: string): string {
  let base = endpoint.trim().replace(/\/+$/, "");
  if (!base) return "";
  if (base.endsWith("/v1")) return base;
  return `${base}/v1`;
}

export function openAiModelsUrl(base: string): string {
  return `${normalizeOpenAiCompatibleBase(base)}/models`;
}

export function openAiChatCompletionsUrl(base: string): string {
  return `${normalizeOpenAiCompatibleBase(base)}/chat/completions`;
}
