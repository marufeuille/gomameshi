// Minimal replacement for the parts of @hatch/space-sdk this app used.
//
// An action is a zod-typed request/response pair plus a handler. The
// handler gets a Ctx whose db() returns a Drizzle client over D1, so the
// action bodies in actions.ts run unchanged on Workers.
//
// This file is imported (type-only) by the client, so it must not touch
// Workers globals such as D1Database; those live in runtime.ts.

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { z } from "zod";

export { z };

export interface Ctx {
  db<TSchema extends Record<string, unknown>>(): DrizzleD1Database<TSchema>;
  /**
   * Kept for source compatibility with the Space runtime. The client
   * refetches through React Query after every mutation, so there is
   * nothing to push from the server.
   */
  invalidateQueries(): void;
}

export interface ActionDef<
  Req extends z.ZodType = z.ZodType,
  Res extends z.ZodType = z.ZodType,
> {
  description: string;
  request: Req;
  response: Res;
  handler(ctx: Ctx, args: z.infer<Req>): Promise<z.infer<Res>>;
}

export function defineAction<Req extends z.ZodType, Res extends z.ZodType>(
  def: ActionDef<Req, Res>,
): ActionDef<Req, Res> {
  return def;
}

// The handler's args are contravariant, so a map of concrete actions is
// only assignable to a record whose request/response types are `any`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ActionsModule = Record<string, ActionDef<any, any>>;
