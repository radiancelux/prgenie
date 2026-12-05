/** Serializes concurrent calls per normalized OpenAI-compatible endpoint URL. */
const queues = new Map<string, Promise<void>>();

export async function withEndpointConcurrency<T>(
  endpoint: string,
  maxConcurrent: number,
  fn: () => Promise<T>,
): Promise<T> {
  const key = endpoint.trim();
  if (Math.max(1, Math.floor(maxConcurrent) || 1) > 1) {
    return fn();
  }
  const previous = queues.get(key) ?? Promise.resolve();
  let resolveNext!: () => void;
  const next = new Promise<void>((r) => {
    resolveNext = r;
  });
  queues.set(
    key,
    previous.then(() => next),
  );
  await previous;
  try {
    return await fn();
  } finally {
    resolveNext();
  }
}

/** Test helper */
export function resetEndpointConcurrencyQueues(): void {
  queues.clear();
}
