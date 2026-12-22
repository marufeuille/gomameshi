// Bounded request body reading helpers.
//
// Strictly validates Content-Length before reading, then reads the body
// stream incrementally and cancels immediately once the byte limit is
// exceeded, so oversized payloads never buffer into the Worker isolate.

/** Maximum request body size for JSON-RPC POST /mcp (1 MiB). */
export const MAX_MCP_BODY_BYTES = 1024 * 1024;

/** Maximum request body size for HTML form POST endpoints (64 KiB). */
export const MAX_FORM_BODY_BYTES = 64 * 1024;

export type BoundedBodyError = "too_large" | "invalid_content_length";

export type BoundedBytesResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: BoundedBodyError };

export type BoundedFormResult =
  | { ok: true; form: FormData; bytes: Uint8Array }
  | { ok: false; reason: BoundedBodyError | "invalid_form" };

/**
 * Strictly parses a Content-Length header per RFC 9110:
 * - absent header -> `{ ok: true, value: null }`
 * - one or more identical ASCII digit strings -> `{ ok: true, value }`
 * - empty, non-digit, negative, decimal, scientific, or conflicting values -> `{ ok: false }`
 */
export function parseContentLength(raw: string | null): { ok: true; value: bigint | null } | { ok: false } {
  if (raw === null) return { ok: true, value: null };
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.length === 0) return { ok: false };
  let value: bigint | null = null;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return { ok: false };
    const parsed = BigInt(part);
    if (value === null) value = parsed;
    else if (parsed !== value) return { ok: false };
  }
  return { ok: true, value };
}

/**
 * Checks only the Content-Length header against `maxBytes` without reading
 * or cloning the request body.
 */
export function checkContentLength(
  request: Request,
  maxBytes: number,
): { ok: true } | { ok: false; reason: BoundedBodyError } {
  const parsed = parseContentLength(request.headers.get("content-length"));
  if (!parsed.ok) return { ok: false, reason: "invalid_content_length" };
  if (parsed.value !== null && parsed.value > BigInt(maxBytes)) return { ok: false, reason: "too_large" };
  return { ok: true };
}

async function cancelQuietly(request: Request): Promise<void> {
  if (request.body && !request.bodyUsed && !request.body.locked) {
    await request.body.cancel("payload refused").catch(() => {});
  }
}

/**
 * Reads a request body up to `maxBytes` bytes.
 * Refuses invalid or oversized Content-Length before touching the stream,
 * and cancels the stream immediately if actual bytes exceed `maxBytes`.
 */
export async function readBoundedBytes(request: Request, maxBytes: number): Promise<BoundedBytesResult> {
  const lenCheck = checkContentLength(request, maxBytes);
  if (!lenCheck.ok) {
    await cancelQuietly(request);
    return lenCheck;
  }
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("payload too large").catch(() => {});
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return { ok: true, bytes: new Uint8Array(0) };
  if (chunks.length === 1) return { ok: true, bytes: chunks[0]! };
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

/**
 * Builds a Request with the same URL, method, and headers (minus
 * transfer-encoding, and with content-length set to the exact byte length)
 * backed by already-bounded bytes.
 */
export function rebuildRequest(request: Request, bytes: Uint8Array): Request {
  const headers = new Headers(request.headers);
  headers.delete("transfer-encoding");
  headers.set("content-length", String(bytes.byteLength));
  return new Request(request.url, {
    method: request.method,
    headers,
    body: bytes,
  });
}

/**
 * Reads a form POST body up to `maxBytes` bytes and parses it as FormData.
 * Returns both the parsed FormData and the raw bytes so callers that must
 * pass a Request onward (e.g. POST /authorize) can rebuild it without
 * re-buffering or cloning the original stream.
 */
export async function readBoundedFormData(request: Request, maxBytes: number): Promise<BoundedFormResult> {
  const body = await readBoundedBytes(request, maxBytes);
  if (!body.ok) return body;
  try {
    const form = await rebuildRequest(request, body.bytes).formData();
    return { ok: true, form, bytes: body.bytes };
  } catch {
    return { ok: false, reason: "invalid_form" };
  }
}
