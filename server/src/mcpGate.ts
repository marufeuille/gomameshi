// How /mcp refuses an account that may not use it (see the billing gate in
// worker.ts), at the level of JSON-RPC messages.
//
// The handshake and the tool list carry no records, so they go through:
// the AI client stays connected and shows the tools. A tool call gets a
// normal JSON-RPC answer with isError and a message for the person, which
// the AI reads out. Anything else is refused with 403.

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

/**
 * null to let the request through to the MCP server, or the refusal.
 * GET (the server-to-client stream) and DELETE (end of session) carry no
 * calls and are let through.
 */
export async function refuseToolCalls(request: Request, message: string, accountUrl: string): Promise<Response | null> {
  if (request.method !== "POST") return null;
  const forbidden = () =>
    Response.json(
      { error: "subscription_required", error_description: message, account_url: accountUrl },
      { status: 403 },
    );

  let body: unknown;
  try {
    body = JSON.parse(await request.clone().text());
  } catch {
    return forbidden();
  }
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
 * Whether a /mcp request carries at least one JSON-RPC `tools/call`.
 * Reads a clone of the request so the caller can still forward the original
 * request to the MCP server. Never throws.
 */
export async function hasToolCall(request: Request): Promise<boolean> {
  if (request.method !== "POST") return false;
  let body: unknown;
  try {
    body = JSON.parse(await request.clone().text());
  } catch {
    return false;
  }
  const messages = Array.isArray(body) ? body : [body];
  return messages.some(
    (m) => m != null && typeof m === "object" && (m as JsonRpcMessage).method === "tools/call",
  );
}
