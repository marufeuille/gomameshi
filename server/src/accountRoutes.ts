// The account page (saas mode only; 404 in selfhost mode).
//
// GET  /account                    status, plan, how to connect an AI,
//                                  connected apps, export, delete
// POST /account/grants/:id/revoke  disconnect one AI client
// GET  /account/invite             form to redeem an invitation code
// POST /account/invite             redeem an invitation code
// GET  /account/export             download all of one's data as JSON
// GET  /account/delete             what deleting means, and the confirmation
// POST /account/delete             delete the account and all its data
//
// Everything here stays available to an account whose trial or plan has
// ended, until its data is deleted.

import { getOAuthApi, type OAuthHelpers, type OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import type { Context, Hono } from "hono";
import type { Account } from "./accounts";
import { mcpAccess, settleAccount } from "./billing";
import { formSession } from "./billingRoutes";
import { appMode, billingConfig, publicSiteConfig } from "./config";
import { escapeHtml, jstDateTime, redirect } from "./html";
import { redeemInviteCode } from "./invite";
import { LEGAL_REVISION_NOTICE, type LegalRevisionNotice } from "./legalNotice";
import { MCP_URL_LABEL, connectSteps, latestUpdateSection, legalNoticeBanner, saasPage } from "./publicPages";
import { purgeAccount } from "./purge";
import { rateLimitAccount } from "./rateLimit";
import { RELEASE_NOTES, type ReleaseNote } from "./releaseNotes";
import { accountDetails, billingForms, requireSaas, signInPath, statusLine, type HonoEnv } from "./saasAuth";
import { clearSessionCookie, csrfToken, readSession } from "./session";
import { StripeError, stripeClient } from "./stripe";

type C = Context<HonoEnv>;

const backLink = '<p class="top-nav"><a href="/account">← アカウントへ戻る</a></p>';
const tokenField = (csrf: string) => `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;

const stripeFor = (c: C) => {
  const billing = billingConfig(c.env);
  return billing.ok ? stripeClient(billing.config.stripeSecretKey) : null;
};

/** The client's self-reported name, and its verified domain if it has one. */
async function clientLabel(oauth: Pick<OAuthHelpers, "lookupClient">, clientId: string): Promise<string> {
  let name: string | undefined;
  try {
    name = (await oauth.lookupClient(clientId))?.clientName;
  } catch {
    // A client metadata document that cannot be fetched right now.
  }
  let domain = "";
  if (clientId.startsWith("https://")) {
    try {
      domain = new URL(clientId).hostname;
    } catch {
      // Not a URL after all.
    }
  }
  if (name && domain) return `${name}（${domain}）`;
  return name || domain || "名前のないアプリ";
}

/** How many connected clients the account page lists. */
export const GRANTS_SHOWN = 20;

/**
 * The grants to list, newest of those read first, and whether more were
 * left out.
 *
 * Bounded on purpose. An account may register any number of clients, every
 * grant listed costs a `lookupClient`, and looking up a client id that is an
 * https URL is an outbound fetch (Client ID Metadata Documents are on). Read
 * without a bound, one page view fans out into as many fetches as the account
 * cares to arrange. KV lists by key rather than by date, so past the bound
 * the page shows some of the connections, not the most recent ones; anyone
 * with that many has a client registering itself over and over.
 */
async function grantsToShow(
  oauth: Pick<OAuthHelpers, "listUserGrants">,
  userId: string,
): Promise<{ grants: Awaited<ReturnType<OAuthHelpers["listUserGrants"]>>["items"]; more: boolean }> {
  const grants: Awaited<ReturnType<OAuthHelpers["listUserGrants"]>>["items"] = [];
  let cursor: string | undefined;
  do {
    const page = await oauth.listUserGrants(userId, { cursor });
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor && grants.length <= GRANTS_SHOWN);
  grants.sort((a, b) => b.createdAt - a.createdAt);
  return { grants: grants.slice(0, GRANTS_SHOWN), more: grants.length > GRANTS_SHOWN };
}

async function renderConnectedApps(
  oauth: Pick<OAuthHelpers, "listUserGrants" | "lookupClient">,
  userId: string,
  csrf: string,
): Promise<{ html: string; count: number }> {
  const { grants, more } = await grantsToShow(oauth, userId);
  if (grants.length === 0) {
    return { html: '<div class="box"><p class="muted">接続しているアプリはありません。</p></div>', count: 0 };
  }
  // One lookup per distinct client, however many grants point at it.
  const labels = new Map<string, Promise<string>>();
  const labelOf = (clientId: string) => {
    const known = labels.get(clientId);
    if (known) return known;
    const pending = clientLabel(oauth, clientId);
    labels.set(clientId, pending);
    return pending;
  };
  const items = await Promise.all(
    grants.map(
      async (g) => `<div class="app-card">
<div class="app-meta">
<p><strong>${escapeHtml(await labelOf(g.clientId))}</strong></p>
<p class="muted">許可した日時: ${jstDateTime(g.createdAt * 1000)}</p>
</div>
<form method="post" action="/account/grants/${encodeURIComponent(g.id)}/revoke">${tokenField(csrf)}<button class="btn btn-soft deny">接続を解除する</button></form>
</div>`,
    ),
  );
  const note = more
    ? `<p class="muted">接続が多いため、${GRANTS_SHOWN} 件までを表示しています。</p>`
    : "";
  // 解除するのはごまめし側のアクセス権だけで、AI アプリ側の設定は残る。
  const whatRevokeMeans =
    '<p class="muted">「接続を解除する」で取り消すのは、そのアプリからごまめしを使う権限です。AI アプリ側に追加したコネクタの設定は残ることがあるので、使わなくなった場合はそちらでも削除してください。</p>';
  return { html: items.join("") + note + whatRevokeMeans, count: grants.length };
}

export async function connectedApps(
  oauth: Pick<OAuthHelpers, "listUserGrants" | "lookupClient">,
  userId: string,
  csrf: string,
): Promise<string> {
  return (await renderConnectedApps(oauth, userId, csrf)).html;
}

function connectGuide(mcpUrl: string, opts: { hasConnectedApps: boolean }): string {
  const url = escapeHtml(mcpUrl);
  const lead = opts.hasConnectedApps
    ? ""
    : '<p class="setup-lead-notice">まずは下の URL をお使いの AI に追加して接続しましょう。</p>';
  return `<section class="section-block">
<h2>AI とつなぐ</h2>
${lead}
<div class="setup-box setup-box--compact">
  ${connectSteps(mcpUrl)}
  <div class="connector-sheet">
    <div class="connector-field">
      <div class="connector-field-label"><span>${MCP_URL_LABEL}</span><span class="connector-field-hint">クリックで全選択</span></div>
      <div class="connector-field-val">${url}</div>
    </div>
  </div>
  <div class="first-prompts">
    <p class="first-prompts-title">つないだら、まず話しかけてみましょう</p>
    <ul class="first-prompt-list">
      <li>「お昼に鶏むね肉のグリル 150g と白米 180g を食べた」</li>
      <li>「1日の目標を 1,800 kcal に設定して」</li>
    </ul>
  </div>
</div>
</section>`;
}

function inviteFormCard(account: Account, csrf: string, now: number): string {
  if (account.billingStatus === "comped" && mcpAccess(account, now).allowed) {
    return '<div class="box"><p>すでに招待による無料利用中です。</p></div>';
  }
  const paying = account.billingStatus === "active" || account.billingStatus === "past_due";
  return `<div class="card-surface">
<form method="post" action="/account/invite">${tokenField(csrf)}
${paying ? "<p>コードを使うと招待による無料利用に切り替わり、有料プランの自動更新を停止します（支払い済みの期間が終わった時点で解約となり、以降の請求はありません）。</p>" : ""}
<div class="field-row">
<label class="field-label" for="invite-code">招待コード</label>
<input id="invite-code" name="code" required maxlength="64" autocomplete="off" autocapitalize="characters">
<button class="btn btn-accent approve">コードを使う</button>
</div>
<p class="muted">期間の決まっている招待コードは、使った時点から日数を数えます。</p>
</form>
</div>`;
}

const notices: Record<string, string> = {
  revoked:
    "接続を解除しました。反映まで 1 分ほどかかる場合があります。AI アプリ側のコネクタ設定は残ることがあるので、使わなくなった場合はそちらでも削除してください。",
  invited: "招待コードを適用しました。",
};

/** Failures of a Stripe call made while changing the account. */
function stripeFailure(e: unknown, what: string, message: string): Response {
  if (!(e instanceof StripeError)) throw e;
  console.error(JSON.stringify({ msg: `${what} failed`, status: e.status, code: e.code, error: e.message }));
  return saasPage("ごまめし", `<div class="warn-box"><p class="warn">${message}</p></div>${backLink}`, 502);
}

export interface AccountRouteOptions {
  legalNotice?: LegalRevisionNotice | null;
  releaseNotes?: readonly ReleaseNote[];
  now?: () => number;
}

export function registerAccountRoutes(
  app: Hono<HonoEnv>,
  getOptions: () => OAuthProviderOptions<Env>,
  opts?: AccountRouteOptions,
): void {
  const configuredLegalNotice = opts && "legalNotice" in opts ? opts.legalNotice : LEGAL_REVISION_NOTICE;
  const configuredReleaseNotes =
    opts && "releaseNotes" in opts && opts.releaseNotes !== undefined
      ? opts.releaseNotes
      : RELEASE_NOTES;
  const clock = opts?.now ?? Date.now;
  const saasOnly = async (c: C, next: () => Promise<void>) => {
    if (appMode(c.env) !== "saas") return c.notFound();
    await next();
  };
  app.use("/account", saasOnly);
  app.use("/account/*", saasOnly);

  app.get("/account", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const current = await readSession(cfg.db, c.req.raw, { rotate: true });
    if (!current) return redirect(signInPath("/account"));
    const limited = await rateLimitAccount(
      c.env,
      "account",
      current.session.account.id,
      current.setCookie ? { "set-cookie": current.setCookie } : undefined,
    );
    if (limited) return limited;
    const now = clock();
    const account = await settleAccount(cfg.db, current.session.account, now);
    const csrf = await csrfToken(cfg.sessionSecret, current.session);
    const billing = billingConfig(c.env);
    const site = publicSiteConfig(c.env);
    const done = c.req.query("done");
    const notice =
      c.req.query("checkout") === "done"
        ? account.billingStatus === "active"
          ? '<div class="notice-box"><p>ご契約ありがとうございます。</p></div>'
          : '<div class="notice-box"><p>お申し込みを受け付けました。反映まで数秒かかる場合があります。しばらくしてからページを再読み込みしてください。</p></div>'
        : done && Object.hasOwn(notices, done)
          ? `<div class="notice-box"><p>${notices[done]}</p></div>`
          : "";
    const legalNotice = legalNoticeBanner(configuredLegalNotice, now);
    const latestUpdate = latestUpdateSection(configuredReleaseNotes);
    const apps = await renderConnectedApps(getOAuthApi(getOptions(), c.env), account.id, csrf);
    const canUseMcp = mcpAccess(account, now).allowed;
    const connectSection = `${connectGuide(c.env.MCP_RESOURCE_URL, { hasConnectedApps: apps.count > 0 })}
<section class="section-block">
  <h2>接続しているアプリ</h2>
  ${apps.html}
</section>`;
    const billingSection = billing.ok ? billingForms(account, csrf, billing.config.monthlyYen, now) : "";
    const contact = site.supportEmail
      ? `<p>お問い合わせ先: <a href="mailto:${escapeHtml(site.supportEmail)}">${escapeHtml(site.supportEmail)}</a></p>`
      : "";
    const details = accountDetails(account, now, billing.ok ? billing.config.monthlyYen : null);
    return saasPage(
      "アカウント | ごまめし",
      `<div class="page-head">
  <div class="eyebrow"><span class="eyebrow-sq" aria-hidden="true"></span><span>ACCOUNT</span></div>
  <h1>アカウント</h1>
</div>
${notice}
${legalNotice}
<div class="card-surface">
  <div class="status-header">
    <span class="status-badge"><span class="status-dot" aria-hidden="true"></span>${escapeHtml(statusLine(account, now))}</span>
  </div>
  ${details ? `<div class="status-details">${details}</div>` : ""}
</div>
${canUseMcp ? `${connectSection}\n${billingSection}` : `${billingSection}\n${connectSection}`}
${latestUpdate}
<section class="section-block">
  <h2>データの書き出し</h2>
  <p>食事の記録・食品・レシピ・目標・メモなど、保存されているすべての記録を JSON ファイルで受け取れます。</p>
  <p><a class="btn btn-primary button" href="/account/export" download>JSON をダウンロード</a></p>
</section>
<section class="section-block">
  <h2>お問い合わせ用 ID</h2>
  <p>お問い合わせの際は、この ID をお知らせください。</p>
  <p class="id-box">${escapeHtml(account.id)}</p>
  ${contact}
</section>
<div class="danger-zone">
  <div>
    <form method="post" action="/auth/logout">${tokenField(csrf)}<button class="btn btn-soft deny">サインアウト</button></form>
    <p class="muted">他のブラウザや端末からもログアウトされます。</p>
  </div>
  <a class="danger-link" href="/account/delete">退会してすべてのデータを削除する</a>
</div>`,
      200,
      current.setCookie ? { "set-cookie": current.setCookie } : undefined,
      { wide: true },
    );
  });

  app.post("/account/grants/:id/revoke", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const got = await formSession(c, cfg.db, cfg.origin, cfg.sessionSecret);
    if (got instanceof Response) return got;
    const limited = await rateLimitAccount(c.env, "account", got.session.account.id);
    if (limited) return limited;
    // Grants are stored per user, so this can only ever reach one's own.
    await getOAuthApi(getOptions(), c.env).revokeGrant(c.req.param("id"), got.session.account.id);
    return redirect("/account?done=revoked", undefined, 303);
  });

  app.get("/account/invite", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const current = await readSession(cfg.db, c.req.raw, { rotate: true });
    if (!current) return redirect(signInPath("/account/invite"));
    const limited = await rateLimitAccount(
      c.env,
      "account",
      current.session.account.id,
      current.setCookie ? { "set-cookie": current.setCookie } : undefined,
    );
    if (limited) return limited;
    const now = clock();
    const account = await settleAccount(cfg.db, current.session.account, now);
    const csrf = await csrfToken(cfg.sessionSecret, current.session);
    return saasPage(
      "招待コード | ごまめし",
      `${backLink}
<div class="page-head">
  <div class="eyebrow"><span class="eyebrow-sq" aria-hidden="true"></span><span>INVITE</span></div>
  <h1>招待コードを使う</h1>
</div>
${inviteFormCard(account, csrf, now)}`,
      200,
      current.setCookie ? { "set-cookie": current.setCookie } : undefined,
      { wide: true },
    );
  });

  app.post("/account/invite", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const got = await formSession(c, cfg.db, cfg.origin, cfg.sessionSecret);
    if (got instanceof Response) return got;
    const limited = await rateLimitAccount(c.env, "billing", got.session.account.id);
    if (limited) return limited;
    const code = String(got.form.get("code") ?? "").slice(0, 64);
    const account = await settleAccount(cfg.db, got.session.account);
    try {
      const result = await redeemInviteCode(cfg.db, stripeFor(c), account.id, code);
      if (result.kind === "invalid") {
        return saasPage(
          "ごまめし",
          '<div class="warn-box"><p class="warn">この招待コードは使えません。入力内容をご確認ください。</p></div><p class="top-nav"><a href="/account/invite">← 招待コード入力へ戻る</a></p>',
          400,
        );
      }
      return redirect(result.kind === "redeemed" ? "/account?done=invited" : "/account", undefined, 303);
    } catch (e) {
      return stripeFailure(e, "invite", "決済サービスとの通信に失敗しました。招待コードはまだ使われていません。しばらくしてからお試しください。");
    }
  });

  app.get("/account/export", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const current = await readSession(cfg.db, c.req.raw);
    if (!current) return redirect(signInPath("/account"));
    const { id } = current.session.account;
    const createdAt = new Date().toISOString();
    const stream = await c.env.USER_DB.get(c.env.USER_DB.idFromName(id)).exportJsonStream({
      createdAt,
      includeAuditLogs: false,
    });
    return new Response(stream, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="gomameshi-${createdAt.slice(0, 10)}.json"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  });

  app.get("/account/delete", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const current = await readSession(cfg.db, c.req.raw);
    if (!current) return redirect(signInPath("/account"));
    const a = current.session.account;
    const paid = a.stripeSubscriptionId != null && a.currentPeriodEnd != null && a.currentPeriodEnd > Date.now();
    // 課金履歴があると、退会後は Stripe のカスタマーポータルを開けなくなる。
    const billed = a.stripeCustomerId != null && a.stripeSubscriptionId != null;
    const csrf = await csrfToken(cfg.sessionSecret, current.session);
    return saasPage(
      "退会 | ごまめし",
      `${backLink}
<div class="page-head">
  <div class="eyebrow"><span class="eyebrow-sq" aria-hidden="true"></span><span>DELETE ACCOUNT</span></div>
  <h1>退会とデータの削除</h1>
</div>
<div class="notice-box"><p>データを残して有料プランの自動更新だけ止めたい場合は、退会ではなく、アカウント画面の「お支払い・契約の管理」から解約してください。</p></div>
<div class="warn-box"><ul>
<li>食事の記録・食品・レシピ・目標・メモなど、すべてのデータがすぐに削除されます。元に戻せません。</li>
<li>接続している AI アプリからは使えなくなります。</li>
<li>有料プランはすぐに解約されます。${paid ? `支払い済みの期間（${jstDateTime(a.currentPeriodEnd!)} まで）が残っていても使えなくなり、返金はありません。` : ""}</li>
${billed ? "<li>退会後は、アカウント画面から領収書・お支払い履歴を開けなくなります。必要な場合は、先に「お支払い・契約の管理」から保存してください。</li>" : ""}
<li>同じ Google アカウントで登録し直しても、無料トライアルはご利用いただけません。</li>
</ul></div>
<p>記録を残したい場合は、先に <a href="/account/export" download>JSON をダウンロード</a> してください。</p>
<form method="post" action="/account/delete" class="card-surface">${tokenField(csrf)}
<label class="check-label"><input type="checkbox" name="confirm" value="1" required> <span>すべてのデータが削除され、元に戻せないことを確認しました</span></label>
<button class="btn btn-danger approve">退会する</button></form>`,
      200,
      undefined,
      { wide: true },
    );
  });

  app.post("/account/delete", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const got = await formSession(c, cfg.db, cfg.origin, cfg.sessionSecret);
    if (got instanceof Response) return got;
    const limited = await rateLimitAccount(c.env, "billing", got.session.account.id);
    if (limited) return limited;
    if (got.form.get("confirm") !== "1") {
      return saasPage(
        "ごまめし",
        '<div class="warn-box"><p class="warn">確認欄にチェックを入れてからお進みください。</p></div><p><a href="/account/delete">戻る</a></p>',
        400,
      );
    }
    const { id } = got.session.account;
    const deps = { db: cfg.db, users: c.env.USER_DB, oauth: getOAuthApi(getOptions(), c.env), stripe: stripeFor(c) };
    const signedOut = { "set-cookie": clearSessionCookie() };
    try {
      await purgeAccount(deps, id);
    } catch (e) {
      const row = await cfg.db.prepare("SELECT billing_status FROM users WHERE id = ?").bind(id).first<{ billing_status: string }>();
      if (row?.billing_status !== "deleted") {
        return stripeFailure(e, "account deletion", "決済サービスとの通信に失敗したため、退会は完了していません。しばらくしてからお試しください。");
      }
      // The account is already closed; the daily Cron finishes the rest.
      console.error(JSON.stringify({ msg: "purge interrupted", user: id, error: e instanceof Error ? e.message : String(e) }));
      return saasPage(
        "ごまめし",
        '<div class="box"><p>退会を受け付けました。残りのデータは1日以内に削除されます。</p></div><p><a href="/">トップページへ戻る</a></p>',
        200,
        signedOut,
      );
    }
    console.log(JSON.stringify({ msg: "account deleted", user: id }));
    return saasPage(
      "ごまめし",
      '<div class="box"><p>退会しました。データは削除されました。ご利用ありがとうございました。</p></div><p><a href="/">トップページへ戻る</a></p>',
      200,
      signedOut,
    );
  });
}
