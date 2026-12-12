// Server-side action runtime: builds the Ctx over the user's database and
// runs one action with its request/response schemas enforced.

import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { z } from "zod";
import type { ActionsModule, Ctx } from "./sdk";

export function createCtx(db: DrizzleSqliteDODatabase<Record<string, unknown>>): Ctx {
  return {
    db: <TSchema extends Record<string, unknown>>() =>
      db as unknown as DrizzleSqliteDODatabase<TSchema>,
    invalidateQueries: () => {},
  };
}

/** A request that failed validation or names no action: the caller's fault. */
export class ActionInputError extends Error {}

/**
 * Validates `args` against the action's request schema, runs the
 * handler, and returns the response parsed by the response schema.
 */
export async function runAction(
  actions: ActionsModule,
  name: string,
  rawArgs: unknown,
  ctx: Ctx,
): Promise<unknown> {
  if (!Object.hasOwn(actions, name)) {
    throw new ActionInputError(`unknown action: ${name}`);
  }
  const action = actions[name]!;
  const parsed = action.request.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    throw new ActionInputError(z.prettifyError(parsed.error));
  }
  const out = await action.handler(ctx, parsed.data);
  return action.response.parse(out);
}
