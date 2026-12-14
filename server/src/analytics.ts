// Where sign-ups come from, counted per channel (saas mode only).
//
// Links the operator hands out carry `?ref=<channel>` (/?ref=zenn,
// /?ref=note, /?ref=zenn-pfc-intro). The landing page counts a view under
// that channel, its "Google で始める" button carries the channel on to
// /auth/google, the sign-in state cookie keeps it until Google sends the
// browser back, and a new account is counted under the same channel.
//
// What is written to Workers Analytics Engine is the event, the channel
// name and the referring host, nothing more: no account id, address, user
// agent or anything derived from the Google `sub`, so no event can be tied
// to a person. No script, no extra cookie.
//
// Without the ANALYTICS binding (selfhost, tests) nothing is written, and a
// write that fails never takes the page or the sign-in down with it.
//
// How to query the dataset: DEPLOY.md.

/** What a `ref` handed out in a link may look like. */
const REF_PATTERN = /^[a-z0-9-]{1,40}$/;
/**
 * What a channel may look like once chosen: a `ref`, a referring host, or
 * one of the fixed names below. Analytics Engine refuses an index longer
 * than 96 bytes, and these are all ASCII.
 */
const CHANNEL_PATTERN = /^[a-z0-9.-]{1,96}$/;

/** A `ref` that was there but not in the agreed form. Never recorded as sent. */
export const CHANNEL_INVALID = "invalid";
/** No `ref` and no Referer. */
export const CHANNEL_DIRECT = "direct";
/** No `ref`, and the Referer is this site (back to the landing page from another page of ours). */
export const CHANNEL_INTERNAL = "internal";
/** A Referer host that cannot be used as a channel (an IP literal, an overlong name). */
export const CHANNEL_OTHER = "other";
/** A sign-up that did not start from the landing page's button. */
export const CHANNEL_UNKNOWN = "unknown";

export type TrafficEvent = "lp_view" | "signup";

/** The channel a sign-in carries, or null if what came in is not one. */
export function carriedChannel(value: unknown): string | null {
  return typeof value === "string" && CHANNEL_PATTERN.test(value) ? value : null;
}

/** The Referer's host name (lowercase, ASCII), or "" when there is none or it is not a URL. */
export function refererHost(request: Request): string {
  const referer = request.headers.get("referer");
  if (!referer) return "";
  try {
    return new URL(referer).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * The channel of a landing page view: the `ref` query if it is in the agreed
 * form ("invalid" if not), otherwise where the Referer points.
 */
export function landingChannel(request: Request): { channel: string; refererHost: string } {
  const url = new URL(request.url);
  const host = refererHost(request);
  const ref = url.searchParams.get("ref");
  if (ref !== null) return { channel: REF_PATTERN.test(ref) ? ref : CHANNEL_INVALID, refererHost: host };
  if (!host) return { channel: CHANNEL_DIRECT, refererHost: host };
  if (host === url.hostname.toLowerCase()) return { channel: CHANNEL_INTERNAL, refererHost: host };
  return { channel: CHANNEL_PATTERN.test(host) ? host : CHANNEL_OTHER, refererHost: host };
}

/**
 * Counts one event. `blobs` are [event, channel, detail]; the channel is
 * also the index, so sampling keeps channels apart. Never throws.
 */
export function recordTraffic(
  dataset: AnalyticsEngineDataset | undefined,
  event: TrafficEvent,
  channel: string,
  detail: string,
): void {
  if (!dataset) return;
  try {
    dataset.writeDataPoint({ blobs: [event, channel, detail], doubles: [1], indexes: [channel] });
  } catch (e) {
    console.warn(JSON.stringify({ msg: "traffic event not recorded", event, error: e instanceof Error ? e.message : String(e) }));
  }
}

/** The dataset, if this deployment has one bound. */
export function trafficDataset(env: { ANALYTICS?: AnalyticsEngineDataset }): AnalyticsEngineDataset | undefined {
  return env.ANALYTICS;
}
