import { AsyncLocalStorage } from "node:async_hooks";

import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { sql } from "drizzle-orm";

import { hasRecentPasskey } from "./platform-grants.ts";

import type { BetterAuthOptions } from "better-auth";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";

/**
 * Who may add a passkey (docs/adr/0055). A platform admin needs a passkey sign-in in this session in the last 60
 * minutes, or a one-time permit an operator created. Everyone else enrols as the library allows.
 */
export interface PasskeyEnrolment {
  /** The store instance's database adapter, with the rule applied where a passkey row is stored. */
  adapter(base: ReturnType<typeof drizzleAdapter>): ReturnType<typeof drizzleAdapter>;
  /** Refuses the two registration routes early. */
  before: ReturnType<typeof createAuthMiddleware>;
  /** Runs one request, so the storing step knows which session asked. */
  run<T>(request: () => Promise<T>): Promise<T>;
}

const PATHS: ReadonlySet<string> = new Set([
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
]);

const refused = () =>
  new APIError("FORBIDDEN", {
    code: "PASSKEY_PERMIT_REQUIRED",
    message: "Sign in with a passkey, or ask an operator for an enrolment permit.",
  });

export function createPasskeyEnrolment(o: {
  pool: pg.Pool;
  db: NodePgDatabase<Record<string, unknown>>;
  adapterConfig: Parameters<typeof drizzleAdapter>[1];
  isPlatformAdmin: (userId: string) => Promise<boolean>;
}): PasskeyEnrolment {
  const requests = new AsyncLocalStorage<{ sessionId?: string }>();

  /** True: go ahead without a permit. A failed role lookup throws, so nothing is enrolled. */
  async function exempt(userId: string, sessionId: string | undefined): Promise<boolean> {
    if (!(await o.isPlatformAdmin(userId))) return true;
    return sessionId !== undefined && (await hasRecentPasskey(o.pool, sessionId, userId));
  }

  /** The permit goes and the passkey arrives in one transaction: a failed insert keeps the permit. */
  async function createWithPermit(
    options: BetterAuthOptions,
    userId: string,
    args: Parameters<ReturnType<ReturnType<typeof drizzleAdapter>>["create"]>[0],
  ) {
    return o.db.transaction(async (tx) => {
      // Index: passkey_permits_pkey. A concurrent registration waits here, then finds no row.
      const used = await tx.execute(
        sql`delete from identity.passkey_permits where user_id = ${userId} and expires_at > now() returning user_id`,
      );
      if (used.rows.length !== 1) throw refused();
      return await drizzleAdapter(tx, o.adapterConfig)(options).create(args);
    });
  }

  return {
    adapter: (base) => (options) => {
      const inner = base(options);
      const guarded: typeof inner = {
        ...inner,
        // Cast: the library's generic result type cannot be restated through this branch.
        create: (async (args: Parameters<typeof inner.create>[0]) => {
          if (args.model !== "passkey") return inner.create(args);
          const userId = String((args.data as { userId?: unknown }).userId);
          if (await exempt(userId, requests.getStore()?.sessionId)) return inner.create(args);
          return createWithPermit(options, userId, args);
        }) as typeof inner.create,
        // Our config turns transactions off, so the library's "transaction" is a pass-through that hands out the
        // unguarded adapter: pass this one instead.
        transaction: (callback) => callback(guarded),
      };
      return guarded;
    },
    before: createAuthMiddleware(async (ctx) => {
      if (!PATHS.has(ctx.path)) return;
      const session = await getSessionFromCtx(ctx);
      // Signed out: the library refuses.
      if (session === null) return;
      const store = requests.getStore();
      if (store) store.sessionId = session.session.id;
      if (await exempt(session.user.id, session.session.id)) return;
      // Index: passkey_permits_pkey.
      const permit = await o.pool.query(
        "select 1 from identity.passkey_permits where user_id = $1 and expires_at > now()",
        [session.user.id],
      );
      if (permit.rows.length === 0) throw refused();
    }),
    run: (request) => requests.run({}, request),
  };
}
