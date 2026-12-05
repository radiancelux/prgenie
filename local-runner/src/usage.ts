import { readFile } from "node:fs/promises";
import type { TokenUsage } from "./types.js";

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export type ParsedTokenUsage = Partial<TokenUsage> & { local?: boolean };

function usageFromRecord(raw: Record<string, unknown>): ParsedTokenUsage | null {
  const input = num(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens);
  const output = num(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens);
  const cacheRead = num(
    raw.cacheReadInputTokens ?? raw.cache_read_input_tokens ?? raw.cacheRead ?? raw.cache_read,
  );
  const cacheWrite = num(
    raw.cacheCreationInputTokens ??
      raw.cache_creation_input_tokens ??
      raw.cacheWrite ??
      raw.cache_write,
  );
  if (!input && !output && !cacheRead && !cacheWrite) return null;
  const total = input + output + cacheRead + cacheWrite;
  return { input, output, cacheRead, cacheWrite, total };
}

/** Parse one stream-json log line for agent usage (typically on `type: result`). */
export function parseUsageFromStreamJsonLine(line: string): ParsedTokenUsage | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;

  const local = o.local === true;
  if (o.usage && typeof o.usage === "object") {
    const u = usageFromRecord(o.usage as Record<string, unknown>);
    if (u) return local ? { ...u, local: true } : u;
  }

  if (o.type === "result") {
    if (o.result && typeof o.result === "object") {
      const inner = o.result as Record<string, unknown>;
      if (inner.usage && typeof inner.usage === "object") {
        const u = usageFromRecord(inner.usage as Record<string, unknown>);
        if (u) return local ? { ...u, local: true } : u;
      }
    }
    const u = usageFromRecord(o);
    if (u) return local || o.local === true ? { ...u, local: true } : u;
  }

  return null;
}

export function sumTokenUsages(partials: Partial<TokenUsage>[]): TokenUsage {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  for (const p of partials) {
    input += p.input ?? 0;
    output += p.output ?? 0;
    cacheRead += p.cacheRead ?? 0;
    cacheWrite += p.cacheWrite ?? 0;
  }
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  };
}

export type SplitTokenUsage = { cloud: TokenUsage; local: TokenUsage };

export function splitTokenUsageFromLogContent(content: string): SplitTokenUsage | null {
  const cloud: Partial<TokenUsage>[] = [];
  const local: Partial<TokenUsage>[] = [];
  for (const line of content.split(/\n/)) {
    const parsed = parseUsageFromStreamJsonLine(line);
    if (!parsed) continue;
    if (parsed.local) local.push(parsed);
    else cloud.push(parsed);
  }
  if (cloud.length === 0 && local.length === 0) return null;
  return {
    cloud: cloud.length ? sumTokenUsages(cloud) : zeroUsage(),
    local: local.length ? sumTokenUsages(local) : zeroUsage(),
  };
}

function zeroUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

export function parseTokenUsageFromLogContent(content: string): TokenUsage | null {
  const split = splitTokenUsageFromLogContent(content);
  if (!split) return null;
  const combined = sumTokenUsages([split.cloud, split.local]);
  return combined.total ? combined : null;
}

export function parseCloudTokenUsageFromLogContent(content: string): TokenUsage | null {
  const split = splitTokenUsageFromLogContent(content);
  if (!split || !split.cloud.total) return split?.cloud.total === 0 ? split.cloud : null;
  return split.cloud;
}

export async function sumTokenUsageFromLog(logPath: string): Promise<TokenUsage | null> {
  try {
    const content = await readFile(logPath, "utf8");
    return parseTokenUsageFromLogContent(content);
  } catch {
    return null;
  }
}

export async function splitTokenUsageFromLog(logPath: string): Promise<SplitTokenUsage | null> {
  try {
    const content = await readFile(logPath, "utf8");
    return splitTokenUsageFromLogContent(content);
  } catch {
    return null;
  }
}
