// Telling the operator when something needs a person.
//
// Two things run with nobody watching: the daily Cron (03:00 JST) and the
// Stripe Webhook. A failure in either is silent — and a purge that does not
// happen means data outliving the deletion date the terms promise, which is
// a mismatch with what users were told, not just a bug.
//
// ALERT_WEBHOOK_URL (a secret) receives a POST. Anything that accepts a JSON
// body works; the payload carries `content` (Discord reads this) and `text`
// (Slack reads this) with the same sentence, plus `event` and `detail` for
// anything else. With the secret unset this does nothing, so a deployment
// without it behaves exactly as before.
//
// Never throws and never blocks the caller's own work: a broken webhook must
// not turn a working Stripe Webhook into a failing one.

import { env as globalEnv } from "cloudflare:workers";

export interface AlertEnv {
  ALERT_WEBHOOK_URL?: string;
}

/** How long to wait for the webhook before giving up. */
const TIMEOUT_MS = 3_000;

export type AlertEvent =
  | "cron_failed"
  | "purge_failed"
  | "purge_backlog"
  | "second_live_subscription"
  | "unlinked_subscription"
  // Sent by hand from POST /admin/alert/test, to see that the channel works
  // before a real failure needs it.
  | "test";

/** One line for a human, built from the event and its detail. */
function summarize(event: AlertEvent, detail: Record<string, unknown>): string {
  switch (event) {
    case "cron_failed":
      return `ごまめし: 日次 Cron が失敗しました（${detail.error ?? "理由不明"}）。`;
    case "purge_failed":
      return `ごまめし: データ削除に失敗した件数 ${detail.failed}。規約の削除予定日を過ぎたデータが残っている可能性があります。`;
    case "purge_backlog":
      return `ごまめし: 1回の上限 ${detail.limit} 件いっぱいまで削除しました。滞留している可能性があるので ${"`POST /admin/cron/purge`"}（dryRun）で残りを確認してください。`;
    case "second_live_subscription":
      return `ごまめし: 同じアカウントに有効なサブスクリプションが2つあります。Stripe で手動解約が要ります（アカウント ${detail.user}）。`;
    case "unlinked_subscription":
      return `ごまめし: どのアカウントにも紐づかないサブスクリプションがあります。Stripe での返金か手動の対応が要ります（サブスクリプション ${detail.subscription}、顧客 ${detail.customer}）。`;
    case "test":
      return "ごまめし: 通知の確認です。これが見えていれば、日次 Cron の失敗や二重サブスクリプションも同じ場所に届きます。";
  }
}

/**
 * Posts an alert, and says whether it got through. Resolves false when the
 * secret is unset (nothing to do) or the webhook refused.
 */
export async function sendAlert(
  event: AlertEvent,
  detail: Record<string, unknown> = {},
  env: AlertEnv = globalEnv as AlertEnv,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const url = env.ALERT_WEBHOOK_URL?.trim();
  if (!url) return false;

  const message = summarize(event, detail);
  try {
    const res = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: message,
        text: message,
        event,
        detail,
        service: "gomameshi",
        at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      // The URL itself is a secret: log the status, never the destination.
      console.error(JSON.stringify({ msg: "alert failed", event, status: res.status }));
      return false;
    }
    return true;
  } catch (e) {
    console.error(
      JSON.stringify({ msg: "alert failed", event, error: e instanceof Error ? e.message : String(e) }),
    );
    return false;
  }
}
