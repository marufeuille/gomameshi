import { beforeEach, describe, expect, it } from "vitest";
import { clearAccessKeyCache, verifyAccessJwt } from "../server/src/access";

const TEAM = "example";
const ISS = "https://example.cloudflareaccess.com";
const AUD = "test-aud";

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
    const id = await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD }, fetcher, now);
    expect(id).toEqual({ sub: "user-1", email: "me@example.com" });
  });

  it("caches signing keys", async () => {
    const token = await sign(pair.privateKey, good());
    await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD }, fetcher, now);
    await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD }, fetcher, now);
    expect(fetches).toBe(1);
  });

  it("rejects another app's audience", async () => {
    const token = await sign(pair.privateKey, { ...good(), aud: ["other"] });
    expect(await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD }, fetcher, now)).toBeNull();
  });

  it("rejects an expired token", async () => {
    const token = await sign(pair.privateKey, { ...good(), exp: now - 1 });
    expect(await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD }, fetcher, now)).toBeNull();
  });

  it("rejects a token signed by another key", async () => {
    const other = await keyPair();
    const token = await sign(other.privateKey, good());
    expect(await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD }, fetcher, now)).toBeNull();
  });

  it("rejects a token from another team", async () => {
    const token = await sign(pair.privateKey, { ...good(), iss: "https://evil.cloudflareaccess.com" });
    expect(await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD }, fetcher, now)).toBeNull();
  });

  it("fails closed without configuration", async () => {
    const token = await sign(pair.privateKey, good());
    expect(await verifyAccessJwt(token, { teamDomain: "", aud: "" }, fetcher, now)).toBeNull();
    expect(fetches).toBe(0);
  });

  it("rejects garbage", async () => {
    expect(await verifyAccessJwt("a.b", { teamDomain: TEAM, aud: AUD }, fetcher, now)).toBeNull();
    expect(await verifyAccessJwt(null, { teamDomain: TEAM, aud: AUD }, fetcher, now)).toBeNull();
  });
});
