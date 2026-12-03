import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const POLL_MS = 40;
/** How long a waiter will poll for a live holder before giving up. */
export const STORE_LOCK_DEFAULT_MAX_WAIT_MS = 30_000;
/** Parseable lock from a live pid on this host is stale after this long. */
export const STORE_LOCK_STALE_MS = 5 * 60 * 1000;
/**
 * Empty or unparseable leftover `.store.lock` (create succeeded, record write did not) is
 * treated as stale after this grace, so we don't steal a file mid-write.
 */
export const STORE_LOCK_EMPTY_STALE_MS = 2_000;
/** Log (and keep logging once) when a successful holder keeps the lock this long. */
export const STORE_LOCK_DEFAULT_HOLD_MS = STORE_LOCK_STALE_MS;

export interface StoreLockRecord {
  pid: number;
  hostname: string;
  acquiredAt: string;
}

export type StoreLockHandle = { release: () => void };

export type AcquireStoreLockOptions = {
  maxWaitMs?: number;
  staleMs?: number;
  emptyStaleMs?: number;
  /** Test hook: override writing the JSON record after `O_EXCL` create. */
  writeRecord?: (fd: number, payload: string) => void;
};

export type WithStoreLockOptions = AcquireStoreLockOptions & {
  holdMs?: number;
  onHoldTimeout?: (info: { dataDir: string; heldMs: number; holdMs: number }) => void;
};

function pidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parseLock(raw: string): StoreLockRecord | null {
  try {
    const p = JSON.parse(raw) as Partial<StoreLockRecord>;
    if (
      typeof p.pid === "number" &&
      typeof p.hostname === "string" &&
      typeof p.acquiredAt === "string"
    ) {
      return p as StoreLockRecord;
    }
  } catch {
    // legacy or empty/corrupt leftover
  }
  return null;
}

function recordStillOurs(file: string, record: StoreLockRecord): boolean {
  try {
    const existing = parseLock(readFileSync(file, "utf8"));
    return (
      existing != null &&
      existing.pid === record.pid &&
      existing.hostname === record.hostname &&
      existing.acquiredAt === record.acquiredAt
    );
  } catch {
    return false;
  }
}

export function storeLockFile(dataDir: string): string {
  return path.join(dataDir, ".store.lock");
}

function normalizeAcquireOpts(
  maxWaitMsOrOpts?: number | AcquireStoreLockOptions,
): Required<Pick<AcquireStoreLockOptions, "maxWaitMs" | "staleMs" | "emptyStaleMs">> &
  Pick<AcquireStoreLockOptions, "writeRecord"> {
  const opts =
    typeof maxWaitMsOrOpts === "number" ? { maxWaitMs: maxWaitMsOrOpts } : (maxWaitMsOrOpts ?? {});
  return {
    maxWaitMs: opts.maxWaitMs ?? STORE_LOCK_DEFAULT_MAX_WAIT_MS,
    staleMs: opts.staleMs ?? STORE_LOCK_STALE_MS,
    emptyStaleMs: opts.emptyStaleMs ?? STORE_LOCK_EMPTY_STALE_MS,
    writeRecord: opts.writeRecord,
  };
}

function parseableIsStale(record: StoreLockRecord, staleMs: number, now = Date.now()): boolean {
  const acquired = Date.parse(record.acquiredAt);
  const ageStale = Number.isFinite(acquired) && now - acquired > staleMs;
  if (record.hostname !== os.hostname()) return ageStale;
  if (!pidAlive(record.pid)) return true;
  return ageStale;
}

/**
 * Serialize cross-process writers (stdio MCP + HTTP serve) against the shared job store.
 */
export async function acquireStoreLock(
  dataDir: string,
  maxWaitMsOrOpts: number | AcquireStoreLockOptions = STORE_LOCK_DEFAULT_MAX_WAIT_MS,
): Promise<StoreLockHandle> {
  await mkdir(dataDir, { recursive: true });
  const file = storeLockFile(dataDir);
  const opts = normalizeAcquireOpts(maxWaitMsOrOpts);
  const deadline = Date.now() + opts.maxWaitMs;
  const record: StoreLockRecord = {
    pid: process.pid,
    hostname: os.hostname(),
    acquiredAt: new Date().toISOString(),
  };
  const writeRecord = opts.writeRecord ?? ((fd, payload) => writeFileSync(fd, payload, "utf8"));
  const payload = `${JSON.stringify(record)}\n`;

  for (;;) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for runner store lock (another serve/mcp process?)");
    }
    let existing: StoreLockRecord | null = null;
    let mtimeMs = 0;
    let present = existsSync(file);
    if (present) {
      try {
        existing = parseLock(readFileSync(file, "utf8"));
        const stat = await import("node:fs/promises").then((fs) => fs.stat(file));
        mtimeMs = stat.mtimeMs;
      } catch {
        existing = null;
        present = existsSync(file);
        if (present) {
          try {
            const stat = await import("node:fs/promises").then((fs) => fs.stat(file));
            mtimeMs = stat.mtimeMs;
          } catch {
            present = false;
          }
        }
      }
    }
    if (present && existing && !parseableIsStale(existing, opts.staleMs)) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      continue;
    }
    if (present && !existing && Date.now() - mtimeMs < opts.emptyStaleMs) {
      // Grace for a creator that has not finished writing the JSON record yet.
      await new Promise((r) => setTimeout(r, POLL_MS));
      continue;
    }
    if (present) {
      // Stale parseable lock, or an empty/unparseable leftover past the grace window.
      try {
        unlinkSync(file);
      } catch {
        // raced
      }
    }
    let created = false;
    try {
      const fd = openSync(file, "wx");
      created = true;
      try {
        writeRecord(fd, payload);
      } finally {
        closeSync(fd);
      }
      return {
        release: () => {
          try {
            if (recordStillOurs(file, record)) unlinkSync(file);
          } catch {
            // already gone or stolen
          }
        },
      };
    } catch {
      if (created) {
        try {
          unlinkSync(file);
        } catch {
          // raced
        }
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }
}

function defaultHoldTimeoutLog(info: { dataDir: string; heldMs: number; holdMs: number }): void {
  // eslint-disable-next-line no-console
  console.error(
    `[runner] store lock held for ${info.heldMs}ms (limit ${info.holdMs}ms) under ${info.dataDir}; the holder has not released it yet`,
  );
}

/** Data dirs whose lock the current async call chain already holds (makes nesting reentrant). */
const heldStoreLocks = new AsyncLocalStorage<ReadonlySet<string>>();
/** Tail of the in-process waiter chain per data dir; concurrent callers queue, never bypass. */
const inProcessTails = new Map<string, Promise<void>>();

export async function withStoreLock<T>(
  dataDir: string,
  fn: () => Promise<T>,
  maxWaitMsOrOpts: number | WithStoreLockOptions = STORE_LOCK_DEFAULT_MAX_WAIT_MS,
): Promise<T> {
  const key = path.resolve(dataDir);
  const held = heldStoreLocks.getStore();
  if (held?.has(key)) return fn();

  const opts: WithStoreLockOptions =
    typeof maxWaitMsOrOpts === "number" ? { maxWaitMs: maxWaitMsOrOpts } : (maxWaitMsOrOpts ?? {});
  const holdMs = opts.holdMs ?? STORE_LOCK_DEFAULT_HOLD_MS;
  const onHoldTimeout = opts.onHoldTimeout ?? defaultHoldTimeoutLog;

  const prev = inProcessTails.get(key) ?? Promise.resolve();
  let releaseTurn!: () => void;
  const turn = new Promise<void>((r) => (releaseTurn = r));
  const tail = prev.then(() => turn);
  inProcessTails.set(key, tail);
  await prev;
  let releasedTurn = false;
  const finishTurn = (): void => {
    if (releasedTurn) return;
    releasedTurn = true;
    releaseTurn();
    if (inProcessTails.get(key) === tail) inProcessTails.delete(key);
  };
  try {
    const handle = await acquireStoreLock(dataDir, opts);
    const acquiredAt = Date.now();
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    if (holdMs > 0) {
      holdTimer = setTimeout(() => {
        onHoldTimeout({ dataDir: key, heldMs: Date.now() - acquiredAt, holdMs });
      }, holdMs);
      holdTimer.unref?.();
    }
    try {
      return await heldStoreLocks.run(new Set([...(held ?? []), key]), fn);
    } finally {
      if (holdTimer) clearTimeout(holdTimer);
      handle.release();
    }
  } finally {
    finishTurn();
  }
}
