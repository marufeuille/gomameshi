// Typed RPC client. Types come straight from `server/src/actions.ts` — no
// codegen. Each call POSTs `{action, args}` to `/api/actions` and returns
// the typed response; a failed action throws an Error carrying the
// server's message.
//
// `import type` is required: the client bundle must never pull in server
// code. With `verbatimModuleSyntax: true`, dropping `type` is a compile
// error.

import type { z } from "zod";
import type { Actions } from "../../server/src/actions";
import type { ActionsModule } from "../../server/src/sdk";

type Client<A extends ActionsModule> = {
  [K in keyof A]: (
    args: z.input<A[K]["request"]>,
  ) => Promise<z.output<A[K]["response"]>>;
};

export type ApiRequest<C, K extends keyof C> = C[K] extends (
  args: infer Req,
) => Promise<unknown>
  ? Req
  : never;

export type ApiResponse<C, K extends keyof C> = C[K] extends (
  args: never,
) => Promise<infer Res>
  ? Res
  : never;

async function call(action: string, args: unknown): Promise<unknown> {
  const res = await fetch("/api/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ action, args }),
  });
  const body = (await res.json().catch(() => null)) as
    | { error?: unknown }
    | null;
  if (!res.ok) {
    const message =
      body && typeof body.error === "string"
        ? body.error
        : `${res.status} ${res.statusText}`;
    throw new Error(message);
  }
  return body;
}

function createActionClient<A extends ActionsModule>(): Client<A> {
  return new Proxy({} as Client<A>, {
    get: (_target, action) =>
      typeof action === "string"
        ? (args: unknown) => call(action, args)
        : undefined,
  });
}

export const api = createActionClient<typeof Actions>();
