// Operator alerts: what gets posted, and that a broken webhook never becomes
// the caller's problem.

import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendAlert, type AlertEnv } from "../server/src/alert";
import worker from "../server/src/worker";

const URL_ = "https://example.invalid/hook";
const withUrl: AlertEnv = { ALERT_WEBHOOK_URL: URL_ };

/** Records what was posted and answers with `status`. */
function recorder(status = 204) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

describe("operator alerts", () => {
  it("posts a sentence both Discord and Slack can render, plus the raw event", async () => {
    const { calls, fetcher } = recorder();
    const sent = await sendAlert("purge_failed", { failed: 3, ids: ["a", "b"] }, withUrl, fetcher);

    expect(sent).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(URL_);
    const body = calls[0]!.body;
    // Discord reads content, Slack reads text, and both say the same thing.
    expect(body.content).toBe(body.text);
    expect(String(body.content)).toContain("データ削除に失敗した件数 3");
    expect(body.event).toBe("purge_failed");
    expect(body.detail).toEqual({ failed: 3, ids: ["a", "b"] });
    expect(body.service).toBe("gomameshi");
    expect(typeof body.at).toBe("string");
  });

  it("names the account in a second live subscription, so it can be cancelled", async () => {
    const { calls, fetcher } = recorder();
    await sendAlert("second_live_subscription", { user: "acc-1", current: "sub_a", other: "sub_b" }, withUrl, fetcher);

    const text = String(calls[0]!.body.content);
    expect(text).toContain("acc-1");
    expect(text).toContain("手動解約");
  });

  it("carries the reason of a Cron failure", async () => {
    const { calls, fetcher } = recorder();
    await sendAlert("cron_failed", { error: "D1 went away" }, withUrl, fetcher);
    expect(String(calls[0]!.body.content)).toContain("D1 went away");
  });

  it("does nothing, and posts nothing, when the webhook is not configured", async () => {
    const { calls, fetcher } = recorder();
    for (const env of [{}, { ALERT_WEBHOOK_URL: "" }, { ALERT_WEBHOOK_URL: "   " }] satisfies AlertEnv[]) {
      expect(await sendAlert("cron_failed", { error: "x" }, env, fetcher)).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it("reports a refusal without throwing", async () => {
    const { fetcher } = recorder(500);
    expect(await sendAlert("cron_failed", { error: "x" }, withUrl, fetcher)).toBe(false);
  });

  it("swallows a webhook that throws, so the caller's own work still finishes", async () => {
    const fetcher = (async () => {
      throw new Error("connection reset");
    }) as unknown as typeof fetch;
    // No rejection: a broken webhook must not fail the Stripe Webhook.
    expect(await sendAlert("second_live_subscription", { user: "acc-1" }, withUrl, fetcher)).toBe(false);
  });
});

describe("the Cron tells the operator before it fails", () => {
  afterEach(() => vi.unstubAllGlobals());

  const controller = () =>
    ({ cron: "0 18 * * *", scheduledTime: Date.now(), noRetry() {} }) as ScheduledController;

  it("posts an alert and still fails the invocation when the daily job throws", async () => {
    const posted: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    });

    // An APP_MODE the app does not know means the job silently does nothing
    // every night, which is exactly the kind of failure nobody notices.
    const broken = { ...env, APP_MODE: "nonsense", ALERT_WEBHOOK_URL: URL_ } as Env;
    await expect(worker.scheduled(controller(), broken)).rejects.toThrow(/APP_MODE/);

    expect(posted).toHaveLength(1);
    expect(posted[0]!.event).toBe("cron_failed");
    expect(String(posted[0]!.content)).toContain("日次 Cron が失敗しました");
  });

  it("sends nothing when the webhook is not configured, and still fails", async () => {
    const posted: unknown[] = [];
    vi.stubGlobal("fetch", async () => {
      posted.push(1);
      return new Response(null, { status: 204 });
    });

    const broken = { ...env, APP_MODE: "nonsense" } as Env;
    await expect(worker.scheduled(controller(), broken)).rejects.toThrow(/APP_MODE/);
    expect(posted).toEqual([]);
  });
});
