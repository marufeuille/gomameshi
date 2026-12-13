// The account page (saas mode only; 404 in selfhost mode).
//
// GET  /account                    status, plan, how to connect an AI,
//                                  connected apps, export, delete
// POST /account/grants/:id/revoke  disconnect one AI client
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
import { escapeHtml, jstDate, jstDateTime, redirect } from "./html";
import { redeemInviteCode } from "./invite";
import { saasPage } from "./publicPages";
import { listAllGrants, purgeAccount } from "./purge";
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
async function clientLabel(oauth: OAuthHelpers, clientId: string): Promise<string> {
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

async function connectedApps(oauth: OAuthHelpers, userId: string, csrf: string): Promise<string> {
  const grants = (await listAllGrants(oauth, userId)).sort((a, b) => b.createdAt - a.createdAt);
  if (grants.length === 0) {
    return '<div class="box"><p class="muted">接続しているアプリはありません。</p></div>';
  }
  const items = await Promise.all(
    grants.map(
      async (g) => `<div class="app-card">
<div class="app-meta">
<p><strong>${escapeHtml(await clientLabel(oauth, g.clientId))}</strong></p>
<p class="muted">許可した日時: ${jstDateTime(g.createdAt * 1000)}</p>
</div>
<form method="post" action="/account/grants/${encodeURIComponent(g.id)}/revoke">${tokenField(csrf)}<button class="btn btn-soft deny">接続を解除する</button></form>
</div>`,
    ),
  );
  return items.join("");
}

function connectGuide(mcpUrl: string): string {
  const url = escapeHtml(mcpUrl);
  return `<section class="section-block">
<h2>AI とつなぐ</h2>
<div class="setup-box setup-box--compact">
  <input type="radio" name="account-client-tab" id="tab-claude" class="tab-radio" checked>
  <input type="radio" name="account-client-tab" id="tab-chatgpt" class="tab-radio">
  <input type="radio" name="account-client-tab" id="tab-mcp" class="tab-radio">
  <div class="tab-list" role="tablist" aria-label="接続手順">
    <label for="tab-claude" class="tab-label" role="tab">Claude</label>
    <label for="tab-chatgpt" class="tab-label" role="tab">ChatGPT（Web 版）</label>
    <label for="tab-mcp" class="tab-label" role="tab">手元の MCP クライアント</label>
  </div>
  <div class="tab-panels">
    <div class="tab-panel panel-claude" role="tabpanel">
      <ol class="step-list">
        <li class="step-item"><span class="step-idx">1</span><span>「カスタマイズ」→「コネクタ」を開く</span></li>
        <li class="step-item"><span class="step-idx">2</span><span>「+ 追加」→「カスタムコネクタを追加」を選び、下の URL を入力する</span></li>
        <li class="step-item"><span class="step-idx">3</span><span>画面の案内に沿って、ごまめしへのアクセスを許可する</span></li>
      </ol>
    </div>
    <div class="tab-panel panel-chatgpt" role="tabpanel">
      <ol class="step-list">
        <li class="step-item"><span class="step-idx">1</span><span><code>chatgpt.com/plugins</code> を開く</span></li>
        <li class="step-item"><span class="step-idx">2</span><span>「+」→「カスタム MCP サーバーを追加」を選び、下の URL を入力する</span></li>
        <li class="step-item"><span class="step-idx">3</span><span>画面の案内に沿って、ごまめしへのアクセスを許可する</span></li>
      </ol>
      <p class="step-note">ご利用のプランやワークスペースの設定によっては使えない場合があります。</p>
    </div>
    <div class="tab-panel panel-mcp" role="tabpanel">
      <ol class="step-list">
        <li class="step-item"><span class="step-idx">1</span><span>Streamable HTTP と OAuth に対応したクライアントに下の URL を登録します。</span></li>
        <li class="step-item"><span class="step-idx">2</span><div><span>Claude Code の場合:</span><code class="step-code">claude mcp add --transport http gomameshi ${url}</code></div></li>
        <li class="step-item"><span class="step-idx">3</span><span>その後、<code>/mcp</code> からサインインします。</span></li>
      </ol>
    </div>
  </div>
  <div class="connector-sheet">
    <div class="connector-field">
      <div class="connector-field-label"><span>MCP サーバーの URL</span></div>
      <div class="connector-field-val">${url}</div>
    </div>
  </div>
</div>
</section>`;
}

function inviteForm(account: Account, csrf: string, now: number): string {
  if (account.billingStatus === "comped" && mcpAccess(account, now).allowed) return "";
  const paying = account.billingStatus === "active" || account.billingStatus === "past_due";
  return `<details class="disclosure"><summary>招待コードをお持ちの方</summary>
<form method="post" action="/account/invite">${tokenField(csrf)}
${paying ? "<p>コードを使うと招待による無料利用に切り替わり、有料プランは期間終了時に解約されます。</p>" : ""}
<div class="field-row">
<label class="field-label" for="invite-code">招待コード</label>
<input id="invite-code" name="code" required maxlength="64" autocomplete="off" autocapitalize="characters">
<button class="btn btn-accent approve">コードを使う</button>
</div>
</form></details>`;
}

const notices: Record<string, string> = {
  revoked: "接続を解除しました。反映まで1分ほどかかる場合があります。",
  invited: "招待コードを適用しました。",
};

/** Failures of a Stripe call made while changing the account. */
function stripeFailure(e: unknown, what: string, message: string): Response {
  if (!(e instanceof StripeError)) throw e;
  console.error(JSON.stringify({ msg: `${what} failed`, status: e.status, code: e.code, error: e.message }));
  return saasPage("ごまめし", `<div class="warn-box"><p class="warn">${message}</p></div>${backLink}`, 502);
}

export function registerAccountRoutes(app: Hono<HonoEnv>, getOptions: () => OAuthProviderOptions<Env>): void {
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
    const now = Date.now();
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
    const apps = await connectedApps(getOAuthApi(getOptions(), c.env), account.id, csrf);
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
<div class="card-surface">
  <div class="status-header">
    <span class="status-badge"><span class="status-dot" aria-hidden="true"></span>${escapeHtml(statusLine(account, now))}</span>
  </div>
  ${details ? `<div class="status-details">${details}</div>` : ""}
</div>
${billing.ok ? billingForms(account, csrf, billing.config.monthlyYen, now) : ""}
${inviteForm(account, csrf, now)}
${connectGuide(c.env.MCP_RESOURCE_URL)}
<section class="section-block">
  <h2>接続しているアプリ</h2>
  ${apps}
</section>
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
  <form method="post" action="/auth/logout">${tokenField(csrf)}<button class="btn btn-soft deny">ログアウト</button></form>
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
    // Grants are stored per user, so this can only ever reach one's own.
    await getOAuthApi(getOptions(), c.env).revokeGrant(c.req.param("id"), got.session.account.id);
    return redirect("/account?done=revoked", undefined, 303);
  });

  app.post("/account/invite", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const got = await formSession(c, cfg.db, cfg.origin, cfg.sessionSecret);
    if (got instanceof Response) return got;
    const code = String(got.form.get("code") ?? "").slice(0, 64);
    const account = await settleAccount(cfg.db, got.session.account);
    try {
      const result = await redeemInviteCode(cfg.db, stripeFor(c), account.id, code);
      if (result.kind === "invalid") {
        return saasPage(
          "ごまめし",
          `<div class="warn-box"><p class="warn">この招待コードは使えません。入力内容をご確認ください。</p></div>${backLink}`,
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
    const snapshot = await c.env.USER_DB.get(c.env.USER_DB.idFromName(id)).exportAll();
    return new Response(JSON.stringify(snapshot), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="gomameshi-${snapshot.createdAt.slice(0, 10)}.json"`,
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
    const csrf = await csrfToken(cfg.sessionSecret, current.session);
    return saasPage(
      "退会 | ごまめし",
      `${backLink}
<div class="page-head">
  <div class="eyebrow"><span class="eyebrow-sq" aria-hidden="true"></span><span>DELETE ACCOUNT</span></div>
  <h1>退会とデータの削除</h1>
</div>
<div class="warn-box"><ul>
<li>食事の記録・食品・レシピ・目標・メモなど、すべてのデータがすぐに削除されます。元に戻せません。</li>
<li>接続している AI アプリからは使えなくなります。</li>
<li>有料プランはすぐに解約されます。${paid ? `支払い済みの期間（${jstDate(a.currentPeriodEnd!)} まで）が残っていても使えなくなり、返金はありません。` : ""}</li>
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
