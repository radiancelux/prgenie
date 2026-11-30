import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  isRetryableStatus,
  nextRetryDelayMs,
  parseRetryAfter,
  postWebhook,
  signWebhookBody,
  SIGNATURE_HEADER,
  verifyWebhookSignature,
} from "./notify-delivery.js";
import { fakeFetch } from "./notify-test-fixtures.js";

describe("webhook signature (#277)", () => {
  it("signs t.body with HMAC-SHA256 and verifies within tolerance", () => {
    const sig = signWebhookBody("0123456789abcdef", 1_700_000_000, '{"a":1}');
    assert.match(sig, /^t=1700000000,v1=[0-9a-f]{64}$/);
    assert.equal(verifyWebhookSignature("0123456789abcdef", sig, '{"a":1}', 1_700_000_100), true);
  });

  it("rejects a tampered body, wrong secret, or replayed old timestamp", () => {
    const sig = signWebhookBody("0123456789abcdef", 1_700_000_000, '{"a":1}');
    assert.equal(verifyWebhookSignature("0123456789abcdef", sig, '{"a":2}', 1_700_000_000), false);
    assert.equal(verifyWebhookSignature("fedcba9876543210", sig, '{"a":1}', 1_700_000_000), false);
    assert.equal(verifyWebhookSignature("0123456789abcdef", sig, '{"a":1}', 1_700_000_301), false);
  });
});

describe("retry policy (#277)", () => {
  it("retries network-class statuses only (408, 429, 5xx)", () => {
    for (const s of [408, 429, 500, 502, 503]) assert.equal(isRetryableStatus(s), true, String(s));
    for (const s of [400, 401, 403, 404, 410, 422])
      assert.equal(isRetryableStatus(s), false, String(s));
  });

  it("backs off exponentially with jitter in [50%, 100%] and caps at 1h", () => {
    assert.equal(
      nextRetryDelayMs(1, null, () => 1),
      5_000,
    );
    assert.equal(
      nextRetryDelayMs(1, null, () => 0),
      2_500,
    );
    assert.equal(
      nextRetryDelayMs(4, null, () => 1),
      40_000,
    );
    assert.equal(
      nextRetryDelayMs(30, null, () => 1),
      3_600_000,
    );
    const d = nextRetryDelayMs(3, null, Math.random);
    assert.ok(d >= 10_000 && d <= 20_000, String(d));
  });

  it("honors Retry-After (seconds or HTTP date) when longer than the backoff", () => {
    assert.equal(parseRetryAfter("120"), 120_000);
    assert.equal(parseRetryAfter(new Date(10_000 + 30_000).toUTCString(), 10_000), 30_000);
    assert.equal(parseRetryAfter("soon"), null);
    assert.equal(
      nextRetryDelayMs(1, 120_000, () => 1),
      120_000,
    );
    assert.equal(
      nextRetryDelayMs(10, 1_000, () => 1),
      2_560_000,
    );
  });
});

describe("postWebhook (#277)", () => {
  const target = { url: "https://hooks.example/x?key=abc", secret: "0123456789abcdef" };
  const opts = { attempt: 2, idempotencyKey: "job1:failed:4", event: "failed" };

  it("sends JSON with idempotency, event, attempt and signature headers", async () => {
    const f = fakeFetch([204]);
    const res = await postWebhook(
      { ...target, headers: { "X-Sender-Key": "k1" } },
      { a: 1 },
      {
        ...opts,
        fetchImpl: f.impl,
        nowMs: 1_700_000_000_000,
      },
    );
    assert.deepEqual(res, { ok: true, status: 204 });
    const h = f.calls[0].headers;
    assert.equal(h["content-type"], "application/json");
    assert.equal(h["idempotency-key"], "job1:failed:4");
    assert.equal(h["x-prgenie-delivery"], "job1:failed:4");
    assert.equal(h["x-prgenie-event"], "failed");
    assert.equal(h["x-prgenie-attempt"], "2");
    assert.equal(h["x-sender-key"], "k1");
    assert.equal(h["x-prgenie-timestamp"], "1700000000");
    const sig = h[SIGNATURE_HEADER.toLowerCase()];
    assert.equal(verifyWebhookSignature(target.secret, sig, f.calls[0].body, 1_700_000_000), true);
  });

  it("omits the signature without a secret", async () => {
    const f = fakeFetch([200]);
    await postWebhook({ url: target.url }, {}, { ...opts, fetchImpl: f.impl });
    assert.equal(f.calls[0].headers["x-prgenie-signature"], undefined);
  });

  it("classifies 5xx/429 as retryable (with Retry-After) and other 4xx as permanent", async () => {
    const r429 = await postWebhook(
      target,
      {},
      {
        ...opts,
        fetchImpl: fakeFetch([{ status: 429, headers: { "retry-after": "90" } }]).impl,
      },
    );
    assert.equal(r429.ok, false);
    assert.equal(!r429.ok && r429.retryable, true);
    assert.equal(!r429.ok && r429.retryAfterMs, 90_000);
    const r503 = await postWebhook(target, {}, { ...opts, fetchImpl: fakeFetch([503]).impl });
    assert.equal(!r503.ok && r503.retryable, true);
    const r408 = await postWebhook(target, {}, { ...opts, fetchImpl: fakeFetch([408]).impl });
    assert.equal(!r408.ok && r408.retryable, true);
    const r404 = await postWebhook(target, {}, { ...opts, fetchImpl: fakeFetch([404]).impl });
    assert.equal(!r404.ok && r404.retryable, false);
    assert.match(!r404.ok ? r404.error : "", /^HTTP 404/);
  });

  it("treats network errors and timeouts as retryable and never throws", async () => {
    const net = await postWebhook(
      target,
      {},
      {
        ...opts,
        fetchImpl: fakeFetch([new TypeError("fetch failed")]).impl,
      },
    );
    assert.equal(!net.ok && net.retryable, true);
    const hang = (async (_u: unknown, init?: RequestInit) =>
      new Promise((_r, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
      )) as typeof fetch;
    const slow = await postWebhook(target, {}, { ...opts, fetchImpl: hang, timeoutMs: 20 });
    assert.equal(!slow.ok && slow.retryable, true);
    assert.match(!slow.ok ? slow.error : "", /timeout/);
  });

  it("times out a real server that accepts but never answers", async () => {
    const sockets = new Set<import("node:net").Socket>();
    const server = http.createServer(() => {
      /* never respond */
    });
    server.on("connection", (s) => sockets.add(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    try {
      const port = (server.address() as { port: number }).port;
      const started = Date.now();
      const r = await postWebhook(
        { url: `http://127.0.0.1:${port}/hook` },
        {},
        { ...opts, timeoutMs: 100 },
      );
      assert.equal(!r.ok && r.retryable, true);
      assert.match(!r.ok ? r.error : "", /timeout/);
      assert.ok(Date.now() - started < 5_000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
