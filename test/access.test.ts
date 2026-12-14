import { beforeEach, describe, expect, it } from "vitest";
import { accessAllowlist, clearAccessKeyCache, isAllowedIdentity, verifyAccessJwt } from "../server/src/access";

const TEAM = "example";
const ISS = "https://example.cloudflareaccess.com";
const AUD = "test-aud";
// The tokens below are the owner's: sub "user-1", email "me@example.com".
const CONF = {
  teamDomain: TEAM,
  aud: AUD,
  allowed: accessAllowlist({ ACCESS_ALLOWED_EMAILS: "me@example.com" }),
};

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

async function keyPair() {
  return (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
}

async function sign(
  privateKey: CryptoKey,
  payload: Record<string, unknown>,
  kid = "k1",
): Promise<string> {
  const head = enc({ alg: "RS256", kid, typ: "JWT" });
  const body = enc(payload);
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(`${head}.${body}`),
  );
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

describe("verifyAccessJwt", () => {
  let pair: CryptoKeyPair;
  let fetcher: typeof fetch;
  let fetches = 0;
  const now = 1_800_000_000;

  beforeEach(async () => {
    clearAccessKeyCache();
    fetches = 0;
    pair = await keyPair();
    const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    fetcher = (async (input: RequestInfo | URL) => {
      fetches++;
      expect(String(input)).toBe(`${ISS}/cdn-cgi/access/certs`);
      return Response.json({ keys: [{ ...jwk, kid: "k1" }] });
    }) as typeof fetch;
  });

  const good = () => ({
    aud: [AUD],
    iss: ISS,
    sub: "user-1",
    email: "me@example.com",
    exp: now + 600,
    iat: now,
  });

  it("accepts a valid token", async () => {
    const token = await sign(pair.privateKey, good());
    const id = await verifyAccessJwt(token, CONF, fetcher, now);
    expect(id).toEqual({ sub: "user-1", email: "me@example.com" });
  });

  it("caches signing keys", async () => {
    const token = await sign(pair.privateKey, good());
    await verifyAccessJwt(token, CONF, fetcher, now);
    await verifyAccessJwt(token, CONF, fetcher, now);
    expect(fetches).toBe(1);
  });

  it("rejects another app's audience", async () => {
    const token = await sign(pair.privateKey, { ...good(), aud: ["other"] });
    expect(await verifyAccessJwt(token, CONF, fetcher, now)).toBeNull();
  });

  it("rejects an expired token", async () => {
    const token = await sign(pair.privateKey, { ...good(), exp: now - 1 });
    expect(await verifyAccessJwt(token, CONF, fetcher, now)).toBeNull();
  });

  it("rejects a token signed by another key", async () => {
    const other = await keyPair();
    const token = await sign(other.privateKey, good());
    expect(await verifyAccessJwt(token, CONF, fetcher, now)).toBeNull();
  });

  it("rejects a token from another team", async () => {
    const token = await sign(pair.privateKey, { ...good(), iss: "https://evil.cloudflareaccess.com" });
    expect(await verifyAccessJwt(token, CONF, fetcher, now)).toBeNull();
  });

  it("fails closed without configuration", async () => {
    const token = await sign(pair.privateKey, good());
    expect(await verifyAccessJwt(token, { ...CONF, teamDomain: "", aud: "" }, fetcher, now)).toBeNull();
    expect(fetches).toBe(0);
  });

  it("rejects garbage", async () => {
    expect(await verifyAccessJwt("a.b", CONF, fetcher, now)).toBeNull();
    expect(await verifyAccessJwt(null, CONF, fetcher, now)).toBeNull();
  });

  // An Access policy is a snapshot taken at deploy time: a member removed from
  // the Cloudflare account keeps passing Access until the next deploy rewrites
  // it. The allowlist is what actually says who the owner is (GOMA-244).
  it("rejects a valid token for someone off the allowlist", async () => {
    const token = await sign(pair.privateKey, { ...good(), sub: "ex-member", email: "ex@example.com" });
    expect(await verifyAccessJwt(token, CONF, fetcher, now)).toBeNull();
  });

  it("fails closed with an empty allowlist", async () => {
    const token = await sign(pair.privateKey, good());
    const empty = { ...CONF, allowed: accessAllowlist({}) };
    expect(await verifyAccessJwt(token, empty, fetcher, now)).toBeNull();
    // Nothing is fetched, so a token can never cost a certs request here.
    expect(fetches).toBe(0);
  });

  it("accepts the owner by sub when the token carries no email", async () => {
    const { email: _email, ...noEmail } = good();
    const token = await sign(pair.privateKey, noEmail);
    const bySub = { ...CONF, allowed: accessAllowlist({ ACCESS_ALLOWED_SUBS: "other, user-1" }) };
    expect(await verifyAccessJwt(token, bySub, fetcher, now)).toEqual({ sub: "user-1", email: null });
    // An email-only allowlist cannot match a token with no email.
    expect(await verifyAccessJwt(token, CONF, fetcher, now)).toBeNull();
  });
});

describe("accessAllowlist", () => {
  it("splits, trims and lowercases, and treats blanks as unset", () => {
    expect(accessAllowlist({ ACCESS_ALLOWED_EMAILS: " A@example.com , ,b@example.com " })).toEqual({
      subs: [],
      emails: ["a@example.com", "b@example.com"],
    });
    expect(accessAllowlist({ ACCESS_ALLOWED_SUBS: " s1 ,s2" })).toEqual({ subs: ["s1", "s2"], emails: [] });
    expect(accessAllowlist({ ACCESS_ALLOWED_SUBS: "  ", ACCESS_ALLOWED_EMAILS: "" })).toEqual({
      subs: [],
      emails: [],
    });
  });
});

describe("isAllowedIdentity", () => {
  const owner = { sub: "user-1", email: "Me@Example.com" };

  it("allows nobody when the allowlist is empty", () => {
    expect(isAllowedIdentity(owner, accessAllowlist({}))).toBe(false);
  });

  it("matches the email case-insensitively", () => {
    expect(isAllowedIdentity(owner, accessAllowlist({ ACCESS_ALLOWED_EMAILS: "me@example.com" }))).toBe(true);
    expect(isAllowedIdentity(owner, accessAllowlist({ ACCESS_ALLOWED_EMAILS: "someone@example.com" }))).toBe(
      false,
    );
  });

  it("matches the sub exactly", () => {
    expect(isAllowedIdentity(owner, accessAllowlist({ ACCESS_ALLOWED_SUBS: "user-1" }))).toBe(true);
    expect(isAllowedIdentity(owner, accessAllowlist({ ACCESS_ALLOWED_SUBS: "USER-1" }))).toBe(false);
  });

  it("refuses an identity with no email against an email allowlist", () => {
    const anon = { sub: "user-2", email: null };
    expect(isAllowedIdentity(anon, accessAllowlist({ ACCESS_ALLOWED_EMAILS: "me@example.com" }))).toBe(false);
    expect(isAllowedIdentity({ sub: "user-2", email: "  " }, accessAllowlist({ ACCESS_ALLOWED_EMAILS: "me@example.com" }))).toBe(
      false,
    );
  });
});
