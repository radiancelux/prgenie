/**
 * Conservative token estimator for OpenAI-compatible prompts (chars ÷ 3.5, rounded up).
 * Real tokenizers vary; we bias high so contextLimit trips before the server rejects us.
 */
export function estimatePromptTokens(text: string): number {
  const len = text.length;
  if (!len) return 0;
  return Math.ceil(len / 3.5);
}

export class OpenAiContextOverflowError extends Error {
  readonly estimatedTokens: number;
  readonly contextLimit: number;

  constructor(estimatedTokens: number, contextLimit: number) {
    super(
      `OpenAI-compatible prompt exceeds context limit (estimated ${estimatedTokens} tokens, limit ${contextLimit})`,
    );
    this.name = "OpenAiContextOverflowError";
    this.estimatedTokens = estimatedTokens;
    this.contextLimit = contextLimit;
  }
}

/** Shrink prompt tails; keeps the leading instructions/diff-heavy head. */
export function slimPromptForContext(prompt: string, contextLimit: number): string {
  const est = estimatePromptTokens(prompt);
  if (est <= contextLimit) return prompt;
  const targetChars = Math.floor(contextLimit * 3.5 * 0.92);
  if (prompt.length <= targetChars) return prompt;
  const head = prompt.slice(0, targetChars);
  return (
    head +
    "\n\n[runner] Prompt truncated to fit the OpenAI-compatible contextLimit; non-critical tail omitted.\n"
  );
}

export function assertPromptFitsContext(
  prompt: string,
  contextLimit: number,
  afterSlim: boolean,
): void {
  const est = estimatePromptTokens(prompt);
  if (est > contextLimit) {
    const msg = afterSlim ? " after slimming" : "";
    throw new OpenAiContextOverflowError(est, contextLimit);
  }
}
