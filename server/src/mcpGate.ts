// How /mcp refuses an account that may not use it (see the billing gate in
// worker.ts), at the level of JSON-RPC messages.
//
// The handshake and the tool list carry no records, so they go through:
// the AI client stays connected and shows the tools. A tool call gets a
// normal JSON-RPC answer with isError and a message for the person, which
// the AI reads out. Anything else is refused with 403.

import { checkContentLength, MAX_MCP_BODY_BYTES, readBoundedBytes, type BoundedBodyError } from "./requestBody";

/** Messages that read no user data and so go through even when refused. */
const ALWAYS_ALLOWED = new Set(["initialize", "ping", "tools/list"]);

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
}

const isAllowed = (m: JsonRpcMessage) =>
  typeof m.method !== "string" // a response from the client, not a request
    ? m.id !== undefined
    : ALWAYS_ALLOWED.has(m.method) || m.method.startsWith("notifications/");

const bodyErrorResponse = (reason: BoundedBodyError) =>
  reason === "too_large"
    ? Response.json({ error: "too_large" }, { status: 413 })
    : Response.json({ error: "invalid_content_length" }, { status: 400 });

function decodeJsonRpc(bytes: Uint8Array): { ok: true; value: unknown } | { ok: false } {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/**
 * Evaluates already-bounded POST /mcp bytes against the billing gate.
 * Returns null to let the request through to the MCP server, or the refusal.
 */
export function refuseToolCallsFromBytes(bytes: Uint8Array, message: string, accountUrl: string): Response | null {
  const forbidden = () =>
    Response.json(
      { error: "subscription_required", error_description: message, account_url: accountUrl },
      { status: 403 },
    );

  const decoded = decodeJsonRpc(bytes);
  if (!decoded.ok) return forbidden();
  const body = decoded.value;
  const messages = (Array.isArray(body) ? body : [body]) as JsonRpcMessage[];
  if (messages.length === 0 || messages.some((m) => !m || typeof m !== "object")) return forbidden();
  if (messages.every(isAllowed)) return null;

  const [only] = messages;
  if (messages.length === 1 && only!.method === "tools/call" && (typeof only!.id === "string" || typeof only!.id === "number")) {
    return Response.json({
      jsonrpc: "2.0",
      id: only!.id,
      result: { content: [{ type: "text", text: message }], isError: true },
    });
  }
  return forbidden();
}

/**
 * null to let the request through to the MCP server, or the refusal.
 * GET (the server-to-client stream) and DELETE (end of session) carry no
 * calls and are let through.
 * Refuses oversized or invalid Content-Length POST bodies before cloning or parsing.
 */
export async function refuseToolCalls(request: Request, message: string, accountUrl: string): Promise<Response | null> {
  if (request.method !== "POST") return null;
  const lenCheck = checkContentLength(request, MAX_MCP_BODY_BYTES);
  if (!lenCheck.ok) {
    if (request.body && !request.bodyUsed && !request.body.locked) {
      await request.body.cancel("payload refused").catch(() => {});
    }
    return bodyErrorResponse(lenCheck.reason);
  }

  const body = await readBoundedBytes(request.clone(), MAX_MCP_BODY_BYTES);
  if (!body.ok) {
    if (request.body && !request.bodyUsed && !request.body.locked) {
      await request.body.cancel("payload refused").catch(() => {});
    }
    return bodyErrorResponse(body.reason);
  }
  return refuseToolCallsFromBytes(body.bytes, message, accountUrl);
}

/**
 * Whether already-bounded POST /mcp bytes carry at least one JSON-RPC `tools/call`.
 * Never throws.
 */
export function hasToolCallFromBytes(bytes: Uint8Array): boolean {
  const decoded = decodeJsonRpc(bytes);
  if (!decoded.ok) return false;
  const body = decoded.value;
  const messages = Array.isArray(body) ? body : [body];
  return messages.some(
    (m) => m != null && typeof m === "object" && (m as JsonRpcMessage).method === "tools/call",
  );
}

/**
 * Whether a /mcp request carries at least one JSON-RPC `tools/call`.
 * Checks Content-Length before cloning and caps streamed bytes at
 * MAX_MCP_BODY_BYTES so the caller can still forward a valid request.
 * Never throws.
 */
export async function hasToolCall(request: Request): Promise<boolean> {
  if (request.method !== "POST") return false;
  if (!checkContentLength(request, MAX_MCP_BODY_BYTES).ok) return false;
  try {
    const body = await readBoundedBytes(request.clone(), MAX_MCP_BODY_BYTES);
    if (!body.ok) return false;
    return hasToolCallFromBytes(body.bytes);
  } catch {
    return false;
  }
}
