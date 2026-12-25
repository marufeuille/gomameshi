// Browser sessions (saas mode).
//
// The cookie holds a random 256-bit token; the control D1 holds only its
// SHA-256, so a copy of the database cannot be replayed as a cookie.
// Sessions live in D1 rather than KV so that deleting an account (or
// signing out) ends them at once, without KV's caching window.
//
// A session lasts 30 days from when its token was issued. Page views
// rotate the token once a day; the old token keeps working for a minute so
// requests already in flight do not fail.

import { getAccount, type Account } from "./accounts";
import { hmacB64url, randomToken, readCookie, sha256Hex, timingSafeEqual } from "./tokens";

export const SESSION_COOKIE = "__Host-session";
export const SESSION_TTL_MS = 30 * 86_400_000;
export const ROTATE_AFTER_MS = 86_400_000;
const ROTATION_GRACE_MS = 60_000;
const TOUCH_AFTER_MS = 5 * 60_000;

export interface Session {
  idHash: string;
  account: Account;
}

function sessionCookie(token: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

export const clearSessionCookie = (): string => sessionCookie("", 0);

/** Starts a session for an account. */
export async function createSession(
  db: D1Database,
  userId: string,
  now = Date.now(),
): Promise<{ idHash: string; setCookie: string }> {
  const token = randomToken(32);
  const idHash = await sha256Hex(token);
  await db
    .prepare(
      "INSERT INTO sessions (id_hash, user_id, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(idHash, userId, now + SESSION_TTL_MS, now, now)
    .run();
  return { idHash, setCookie: sessionCookie(token, SESSION_TTL_MS / 1000) };
}

interface SessionRow {
  id_hash: string;
  user_id: string;
  created_at: number;
  last_seen_at: number;
}

/**
 * The request's live session and its account, or null when there is no
 * cookie, the session ended, or the account is gone. With `rotate`, a
 * token older than a day is replaced and `setCookie` carries the new one.
 */
export async function readSession(
  db: D1Database,
  req: Request,
  opts: { rotate?: boolean; now?: number } = {},
): Promise<{ session: Session; setCookie?: string } | null> {
  const now = opts.now ?? Date.now();
  const token = readCookie(req, SESSION_COOKIE);
  if (!token || token.length > 100) return null;
  const idHash = await sha256Hex(token);
  const row = await db
    .prepare("SELECT id_hash, user_id, created_at, last_seen_at FROM sessions WHERE id_hash = ? AND expires_at > ?")
    .bind(idHash, now)
    .first<SessionRow>();
  if (!row) return null;
  const account = await getAccount(db, row.user_id);
  if (!account) return null;

  if (opts.rotate && now - row.created_at >= ROTATE_AFTER_MS) {
    const fresh = await createSession(db, account.id, now);
    await db
      .prepare("UPDATE sessions SET expires_at = min(expires_at, ?) WHERE id_hash = ?")
      .bind(now + ROTATION_GRACE_MS, idHash)
      .run();
    return { session: { idHash: fresh.idHash, account }, setCookie: fresh.setCookie };
  }
  if (now - row.last_seen_at >= TOUCH_AFTER_MS) {
    await db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").bind(now, idHash).run();
  }
  return { session: { idHash, account } };
}

/**
 * Ends all sessions for the request's account, if any.
 * Falls back to deleting the single session token when the session row
 * cannot be resolved to a user_id.
 */
export async function destroySession(db: D1Database, req: Request): Promise<void> {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token || token.length > 100) return;
  const idHash = await sha256Hex(token);
  const row = await db
    .prepare("SELECT user_id FROM sessions WHERE id_hash = ?")
    .bind(idHash)
    .first<{ user_id: string }>();
  if (row?.user_id) {
    await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(row.user_id).run();
  } else {
    await db.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(idHash).run();
  }
}

// ---------------------------------------------------------------- CSRF

/** The form token for state-changing POSTs in this session. */
export function csrfToken(secret: string, session: Session): Promise<string> {
  return hmacB64url(secret, `csrf\0${session.idHash}`);
}

export async function checkCsrfToken(secret: string, session: Session, token: unknown): Promise<boolean> {
  return typeof token === "string" && timingSafeEqual(token, await csrfToken(secret, session));
}

/**
 * Whether a state-changing request came from one of our own pages: the
 * browser's Sec-Fetch-Site / Origin must name this origin. A request that
 * carries neither is refused.
 */
export function isSameOriginRequest(req: Request, origin: string): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const from = req.headers.get("origin");
  if (from) return from === origin;
  return site === "same-origin";
}

/**
 * A same-origin path to return to after sign-in, or null. Only plain
 * relative paths are allowed ("/account", "/authorize?..."): no scheme, no
 * host, no protocol-relative "//" and no backslashes, so it can never send
 * the browser to another site.
 */
export function safeReturnTo(value: string | null | undefined, origin: string): string | null {
  if (!value || value.length > 2048) return null;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  const out = `${url.pathname}${url.search}`;
  if (!out.startsWith("/") || out.startsWith("//") || out.includes("\\")) return null;
  if (/[\u0000-\u001f\u007f]/.test(out)) return null;
  return out;
}
