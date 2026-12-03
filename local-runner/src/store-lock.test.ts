import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { acquireStoreLock, storeLockFile, withStoreLock } from "./store-lock.js";

describe("store lock", () => {
  let dir = "";

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "prgenie-lock-"));
  });

  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("serializes concurrent withStoreLock calls in-process", async () => {
    const order: number[] = [];
    await Promise.all([
      withStoreLock(dir, async () => {
        order.push(1);
        await new Promise((r) => setTimeout(r, 30));
        order.push(2);
      }),
      withStoreLock(dir, async () => {
        order.push(3);
      }),
    ]);
    assert.deepEqual(order, [1, 2, 3]);
  });

  it("a caller arriving while the lock is held waits instead of bypassing it", async () => {
    const order: number[] = [];
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const first = withStoreLock(dir, async () => {
      order.push(1);
      entered();
      await new Promise((r) => setTimeout(r, 30));
      order.push(2);
    });
    await inside;
    await withStoreLock(dir, async () => {
      order.push(3);
    });
    await first;
    assert.deepEqual(order, [1, 2, 3]);
  });

  it("nested withStoreLock in the same call chain is reentrant", async () => {
    const result = await withStoreLock(dir, async () => withStoreLock(dir, async () => "inner"));
    assert.equal(result, "inner");
  });

  it("release clears lock file", async () => {
    const handle = await acquireStoreLock(dir);
    handle.release();
    const again = await acquireStoreLock(dir);
    again.release();
  });

  it("an empty leftover lock file does not wedge writers", async () => {
    const file = storeLockFile(dir);
    writeFileSync(file, "");
    const t0 = Date.now();
    const handle = await acquireStoreLock(dir, { maxWaitMs: 1000, emptyStaleMs: 0 });
    const elapsed = Date.now() - t0;
    handle.release();
    assert.ok(elapsed < 800, `acquire took ${elapsed}ms on an empty leftover lock`);
    assert.equal(existsSync(file), false);
  });

  it("an unparseable leftover lock file does not wedge writers", async () => {
    const file = storeLockFile(dir);
    writeFileSync(file, "not-a-lock-record");
    const handle = await acquireStoreLock(dir, { maxWaitMs: 1000, emptyStaleMs: 0 });
    handle.release();
    assert.equal(existsSync(file), false);
  });

  it("a live parseable lock still times out instead of being stolen early", async () => {
    const first = await acquireStoreLock(dir);
    await assert.rejects(
      () => acquireStoreLock(dir, { maxWaitMs: 150 }),
      /timed out waiting for runner store lock/,
    );
    first.release();
    const again = await acquireStoreLock(dir, { maxWaitMs: 500 });
    again.release();
  });

  it("unlinks a leftover file if writing the lock record fails", async () => {
    const file = storeLockFile(dir);
    await assert.rejects(
      () =>
        acquireStoreLock(dir, {
          maxWaitMs: 200,
          writeRecord: () => {
            throw new Error("ENOSPC");
          },
        }),
      /timed out waiting for runner store lock/,
    );
    assert.equal(existsSync(file), false, "failed record write must not leave an empty lock file");
  });

  it("after a failed record write, a later acquire succeeds", async () => {
    await assert.rejects(
      () =>
        acquireStoreLock(dir, {
          maxWaitMs: 80,
          writeRecord: () => {
            throw new Error("ENOSPC");
          },
        }),
      /timed out waiting for runner store lock/,
    );
    const handle = await acquireStoreLock(dir, { maxWaitMs: 500, emptyStaleMs: 0 });
    handle.release();
  });

  it("logs when a holder exceeds the hold timeout", async () => {
    let warnings = 0;
    let releaseFn!: () => void;
    const held = new Promise<void>((r) => {
      releaseFn = r;
    });
    const run = withStoreLock(dir, () => held, {
      holdMs: 30,
      onHoldTimeout: () => {
        warnings += 1;
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(warnings, 1);
    releaseFn();
    await run;
  });

  it("releases the in-process queue after a holder finishes even if it overran the hold timeout", async () => {
    const order: number[] = [];
    let releaseFn!: () => void;
    const held = new Promise<void>((r) => {
      releaseFn = r;
    });
    const first = withStoreLock(
      dir,
      async () => {
        order.push(1);
        await held;
        order.push(2);
      },
      { holdMs: 20, onHoldTimeout: () => undefined },
    );
    await new Promise((r) => setTimeout(r, 40));
    const second = withStoreLock(dir, async () => {
      order.push(3);
    });
    releaseFn();
    await Promise.all([first, second]);
    assert.deepEqual(order, [1, 2, 3]);
  });
});
