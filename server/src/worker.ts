// Worker entry: the React app as static assets, and the action API the
// client calls (`POST /api/actions` with `{action, args}`).

import { Hono } from "hono";
import { verifyAccessJwt, type AccessIdentity } from "./access";
import { Actions } from "./actions";
import { ActionInputError, createCtx, runAction } from "./runtime";
import * as schema from "./schema";

type AppEnv = {
  Bindings: Env & {
    // Local development only (.dev.vars). Never set in wrangler.jsonc.
    ACCESS_DEV_BYPASS?: string;
  };
  Variables: { identity: AccessIdentity };
};

export const app = new Hono<AppEnv>();

app.use("/api/*", async (c, next) => {
  if (c.env.ACCESS_DEV_BYPASS === "1") {
    c.set("identity", { sub: "dev", email: null });
    return next();
  }
  const identity = await verifyAccessJwt(c.req.header("Cf-Access-Jwt-Assertion"), {
    teamDomain: c.env.ACCESS_TEAM_DOMAIN,
    aud: c.env.ACCESS_AUD,
  });
  if (!identity) return c.json({ error: "unauthorized" }, 401);
  c.set("identity", identity);
  return next();
});

app.post("/api/actions", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "リクエストが JSON ではありません" }, 400);
  }
  const { action, args } = (body ?? {}) as { action?: unknown; args?: unknown };
  if (typeof action !== "string") {
    return c.json({ error: "action がありません" }, 400);
  }
  try {
    const result = await runAction(Actions, action, args, createCtx(c.env.DB, schema));
    return c.json(result);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof ActionInputError) return c.json({ error: message }, 400);
    console.error(JSON.stringify({ msg: "action failed", action, error: message }));
    // Handler errors carry user-facing Japanese messages ("指定された食品が
    // 見つかりません"), which the client shows as they are.
    return c.json({ error: message }, 422);
  }
});

app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
