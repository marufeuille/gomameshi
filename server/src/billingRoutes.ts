// Billing routes (saas mode only; 404 in selfhost mode).
//
// POST /billing/checkout   start the monthly plan in Stripe Checkout
// POST /billing/portal     Stripe's customer portal: card, cancel, receipts
// POST /webhooks/stripe    Stripe Webhook (signature checked, each event once)

import type { Context, Hono } from "hono";
import { getAccount } from "./accounts";
import {
  checkoutPlan,
  createCheckoutSession,
  createPortalSession,
  ensureCustomer,
  handleStripeEvent,
  settleAccount,
} from "./billing";
import { appMode, billingConfig, saasConfig, type BillingConfig } from "./config";
import { redirect } from "./html";
import { saasPage } from "./publicPages";
import { rateLimitAccount } from "./rateLimit";
import { MAX_FORM_BODY_BYTES, readBoundedBytes, readBoundedFormData } from "./requestBody";
import { requireSaas, signInPath, type HonoEnv } from "./saasAuth";
import { checkCsrfToken, isSameOriginRequest, readSession, type Session } from "./session";
import { StripeError, stripeClient, verifyStripeSignature, type StripeEvent } from "./stripe";

type C = Context<HonoEnv>;

/** Webhook bodies larger than this are refused unread. */
export const MAX_WEBHOOK_BYTES = 1_000_000;

const notReady = () =>
  saasPage("ごまめし", '<div class="box"><p>お支払いの受付を準備中です。しばらくしてからお試しください。</p></div>', 503);
const badRequest = () => saasPage("ごまめし", '<div class="warn-box"><p class="warn">不正なリクエストです。</p></div>', 403);
const badFormRequest = () => saasPage("ごまめし", '<div class="warn-box"><p class="warn">不正なリクエストです。</p></div>', 400);
const tooLarge = () =>
  saasPage("ごまめし", '<div class="warn-box"><p class="warn">リクエストのサイズが大きすぎます。</p></div>', 413);
const stripeDown = () =>
  saasPage(
    "ごまめし",
    '<div class="warn-box"><p class="warn">決済サービスとの通信に失敗しました。しばらくしてからお試しください。</p></div><p><a href="/account">アカウントへ戻る</a></p>',
    502,
  );

function requireBilling(c: C): BillingConfig | Response {
  const b = billingConfig(c.env);
  if (!b.ok) {
    console.error(JSON.stringify({ msg: "billing is missing settings", missing: b.missing }));
    return notReady();
  }
  return b.config;
}

/** The session behind a form POST, or the Response refusing it. */
export async function formSession(
  c: C,
  db: D1Database,
  origin: string,
  secret: string,
): Promise<{ session: Session; form: FormData } | Response> {
  if (!isSameOriginRequest(c.req.raw, origin)) return badRequest();
  const current = await readSession(db, c.req.raw);
  if (!current) return redirect(signInPath("/account"), undefined, 303);
  const got = await readBoundedFormData(c.req.raw, MAX_FORM_BODY_BYTES);
  if (!got.ok) return got.reason === "too_large" ? tooLarge() : badFormRequest();
  if (!(await checkCsrfToken(secret, current.session, got.form.get("csrf")))) return badRequest();
  return { session: current.session, form: got.form };
}

export function registerBillingRoutes(app: Hono<HonoEnv>): void {
  const saasOnly = async (c: C, next: () => Promise<void>) => {
    if (appMode(c.env) !== "saas") return c.notFound();
    await next();
  };
  app.use("/billing/*", saasOnly);
  app.use("/webhooks/*", saasOnly);

  app.post("/billing/checkout", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const billing = requireBilling(c);
    if (billing instanceof Response) return billing;
    const got = await formSession(c, cfg.db, cfg.origin, cfg.sessionSecret);
    if (got instanceof Response) return got;
    const limited = await rateLimitAccount(c.env, "billing", got.session.account.id);
    if (limited) return limited;
    if (got.form.get("agree") !== "1") {
      return saasPage(
        "ごまめし",
        '<div class="warn-box"><p class="warn">確認欄にチェックを入れてからお進みください。</p></div><p><a href="/account">アカウントへ戻る</a></p>',
        400,
      );
    }

    const now = Date.now();
    const liveAccount = await getAccount(cfg.db, got.session.account.id);
    if (!liveAccount) return redirect("/account", undefined, 303);
    const account = await settleAccount(cfg.db, liveAccount, now);
    if (account.billingStatus === "comped" || account.billingStatus === "deleted") {
      return redirect("/account", undefined, 303);
    }
    const plan = checkoutPlan(account, now);
    // Already paying (or comped): nothing to buy; the account page says why.
    if (!plan.ok) return redirect("/account", undefined, 303);

    const stripe = stripeClient(billing.stripeSecretKey);
    try {
      const customerId = await ensureCustomer(cfg.db, stripe, account);
      const url = await createCheckoutSession(stripe, {
        accountId: account.id,
        customerId,
        priceId: billing.priceId,
        origin: cfg.origin,
        trialEnd: plan.trialEnd,
      });
      // Paid already, not recorded yet: the account page says to wait.
      return redirect(url ?? "/account?checkout=done", undefined, 303);
    } catch (e) {
      if (!(e instanceof StripeError)) throw e;
      console.error(JSON.stringify({ msg: "checkout failed", status: e.status, code: e.code, error: e.message }));
      return stripeDown();
    }
  });

  app.post("/billing/portal", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const billing = requireBilling(c);
    if (billing instanceof Response) return billing;
    const got = await formSession(c, cfg.db, cfg.origin, cfg.sessionSecret);
    if (got instanceof Response) return got;
    const limited = await rateLimitAccount(c.env, "billing", got.session.account.id);
    if (limited) return limited;
    const liveAccount = await getAccount(cfg.db, got.session.account.id);
    if (!liveAccount) return redirect("/account", undefined, 303);
    const customerId = liveAccount.stripeCustomerId;
    if (!customerId || !liveAccount.stripeSubscriptionId) return redirect("/account", undefined, 303);
    try {
      return redirect(await createPortalSession(stripeClient(billing.stripeSecretKey), customerId, cfg.origin), undefined, 303);
    } catch (e) {
      if (!(e instanceof StripeError)) throw e;
      console.error(JSON.stringify({ msg: "portal failed", status: e.status, code: e.code, error: e.message }));
      return stripeDown();
    }
  });

  app.post("/webhooks/stripe", async (c) => {
    const cfg = saasConfig(c.env);
    const billing = billingConfig(c.env);
    if (!cfg.ok || !billing.ok) {
      console.error(
        JSON.stringify({ msg: "stripe webhook refused: settings missing", missing: [...(cfg.ok ? [] : cfg.missing), ...(billing.ok ? [] : billing.missing)] }),
      );
      return Response.json({ error: "not_configured" }, { status: 503 });
    }
    const body = await readBoundedBytes(c.req.raw, MAX_WEBHOOK_BYTES);
    if (!body.ok) {
      return body.reason === "too_large"
        ? Response.json({ error: "too_large" }, { status: 413 })
        : Response.json({ error: "invalid_content_length" }, { status: 400 });
    }
    let payload: string;
    try {
      payload = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body.bytes);
    } catch {
      return Response.json({ error: "invalid_payload" }, { status: 400 });
    }
    if (!(await verifyStripeSignature(billing.config.webhookSecret, c.req.header("stripe-signature") ?? null, payload))) {
      console.warn(JSON.stringify({ msg: "stripe webhook invalid signature" }));
      return Response.json({ error: "invalid_signature" }, { status: 400 });
    }

    let event: StripeEvent;
    try {
      event = JSON.parse(payload) as StripeEvent;
    } catch {
      return Response.json({ error: "invalid_payload" }, { status: 400 });
    }
    if (typeof event?.id !== "string" || typeof event.type !== "string" || typeof event.data?.object !== "object") {
      return Response.json({ error: "invalid_payload" }, { status: 400 });
    }

    try {
      const outcome = await handleStripeEvent(cfg.config.db, stripeClient(billing.config.stripeSecretKey), event);
      if (outcome === "customer_mismatch" || outcome === "no_account" || outcome === "stopped_closed_account") {
        console.warn(JSON.stringify({ msg: "stripe event anomaly", id: event.id, type: event.type, outcome }));
      } else {
        console.log(JSON.stringify({ msg: "stripe event", id: event.id, type: event.type, outcome }));
      }
      return Response.json({ received: true, outcome });
    } catch (e) {
      // Not recorded as processed: Stripe sends it again later.
      console.error(
        JSON.stringify({ msg: "stripe event failed", id: event.id, type: event.type, error: e instanceof Error ? e.message : String(e) }),
      );
      return Response.json({ error: "processing_failed" }, { status: 500 });
    }
  });
}
