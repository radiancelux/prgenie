import type { RunnerConfig } from "./config.js";
import { validateNotifyHeaders, validateNotifySecret, validateNotifyUrl } from "./notify-config.js";
import { sendTestNotification } from "./notify-outbox.js";
import type { FetchFn } from "./resend.js";
import { loadSettings } from "./settings.js";
import { ValidationError } from "./validation-error.js";

/**
 * POST /api/notify/test and MCP test_notify (#277): one immediate signed POST to the given
 * target, or to the runner default webhook when no url is passed. A stored secret is used only
 * with the stored URL, so it is never sent to a caller-chosen host.
 */
export async function handleTestNotify(
  config: RunnerConfig,
  payload: Record<string, unknown>,
  fetchImpl?: FetchFn,
): Promise<{ status: number; body: unknown }> {
  try {
    let target: { url: string; secret?: string | null; headers?: Record<string, string> };
    if (payload.url !== undefined && payload.url !== null && payload.url !== "") {
      target = { url: validateNotifyUrl(payload.url, "url") };
      if (payload.secret) target.secret = validateNotifySecret(payload.secret, "secret");
      if (payload.headers) target.headers = validateNotifyHeaders(payload.headers, "headers");
    } else {
      const { webhook } = await loadSettings(config.dataDir);
      if (!webhook.url) {
        return {
          status: 400,
          body: { error: "no webhook configured: pass url or save settings.webhook.url first" },
        };
      }
      target = { url: webhook.url, secret: webhook.secret, headers: webhook.headers };
    }
    const result = await sendTestNotification(config, target, { fetchImpl });
    return { status: 200, body: result };
  } catch (err) {
    if (err instanceof ValidationError) return { status: 400, body: { error: err.message } };
    throw err;
  }
}
