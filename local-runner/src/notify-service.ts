import type { RunnerConfig } from "./config.js";
import {
  deliverDueNotifications,
  pruneOutbox,
  reconcileJobTransitions,
  runCheckpointTick,
  type CheckpointTickDeps,
  type NotifyTiming,
} from "./notify-outbox.js";
import type { FetchFn } from "./resend.js";
import { listJobs } from "./store.js";
import type { JobRecord } from "./types.js";

export type NotifyServiceOptions = NotifyTiming & {
  fetchImpl?: FetchFn;
  /** Outbox drain interval (due retries). */
  pollMs?: number;
  /** Job scan interval (missed transitions, checkpoint reminders / auto-continue). */
  scanMs?: number;
  listJobs?: () => Promise<JobRecord[]>;
  continueJob?: CheckpointTickDeps["continueJob"];
};

const DEFAULT_POLL_MS = 3_000;
const DEFAULT_SCAN_MS = 30_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;

/**
 * Background notify loop for `serve` / stdio MCP engines (#277): on start it back-fills
 * transitions missed while the runner was down and resumes pending sends; then it drains due
 * retries every few seconds and rescans jobs (missed transitions, checkpoint reminders and
 * auto-continue) every ~30s, or sooner when {@link kick} / {@link scanSoon} is called.
 */
export class NotifyService {
  private pollTimer: NodeJS.Timeout | null = null;
  private scanTimer: NodeJS.Timeout | null = null;
  private soonTimer: NodeJS.Timeout | null = null;
  private draining: Promise<void> | null = null;
  private drainAgain = false;
  private scanning: Promise<void> | null = null;
  private lastPrune = 0;
  private stopped = false;

  constructor(
    private readonly config: RunnerConfig,
    private readonly opts: NotifyServiceOptions = {},
  ) {}

  start(): Promise<void> {
    this.stopped = false;
    const poll = setInterval(() => void this.drain(), this.opts.pollMs ?? DEFAULT_POLL_MS);
    const scan = setInterval(() => void this.scan(), this.opts.scanMs ?? DEFAULT_SCAN_MS);
    poll.unref?.();
    scan.unref?.();
    this.pollTimer = poll;
    this.scanTimer = scan;
    return this.scan();
  }

  stop(): void {
    this.stopped = true;
    for (const t of [this.pollTimer, this.scanTimer, this.soonTimer]) if (t) clearInterval(t);
    this.pollTimer = this.scanTimer = this.soonTimer = null;
  }

  /** Drain soon (new outbox records). */
  kick(): void {
    void this.drain();
  }

  /** Debounced rescan after a job changed (stage events, worker exits). */
  scanSoon(delayMs = 250): void {
    if (this.stopped || this.soonTimer) return;
    const t = setTimeout(() => {
      this.soonTimer = null;
      void this.scan();
    }, delayMs);
    t.unref?.();
    this.soonTimer = t;
  }

  /** Reconcile + checkpoint tick + drain. Never throws. */
  scan(): Promise<void> {
    if (this.scanning) return this.scanning;
    this.scanning = (async () => {
      try {
        const jobs = await (this.opts.listJobs ?? (() => listJobs(this.config.dataDir)))();
        await reconcileJobTransitions(this.config, jobs, this.opts);
        await runCheckpointTick(this.config, jobs, this.opts);
        const now = (this.opts.now ?? Date.now)();
        if (now - this.lastPrune > PRUNE_EVERY_MS) {
          this.lastPrune = now;
          await pruneOutbox(this.config.dataDir, now);
        }
      } catch (err) {
        if (!this.stopped) {
          console.warn(`[notify] scan failed: ${err instanceof Error ? err.message : err}`);
        }
      } finally {
        this.scanning = null;
      }
      await this.drain();
    })();
    return this.scanning;
  }

  /** One pass over due deliveries; concurrent calls coalesce into one extra pass. */
  drain(): Promise<void> {
    if (this.draining) {
      this.drainAgain = true;
      return this.draining;
    }
    this.draining = (async () => {
      try {
        do {
          this.drainAgain = false;
          await deliverDueNotifications(this.config, this.opts);
        } while (this.drainAgain && !this.stopped);
      } catch (err) {
        if (!this.stopped) {
          console.warn(`[notify] drain failed: ${err instanceof Error ? err.message : err}`);
        }
      } finally {
        this.draining = null;
      }
    })();
    return this.draining;
  }
}
