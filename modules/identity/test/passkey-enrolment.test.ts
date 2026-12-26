import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  call,
  CookieJar,
  ORIGIN,
  RP_ID,
  signedInJar,
  signUpVerified,
  startIdentity,
} from "./support/harness.ts";
import { SoftAuthenticator } from "./support/soft-authenticator.ts";

import type { IdentityPort } from "../src/index.ts";
import type { IdentityHarness } from "./support/harness.ts";

/** Passkey enrolment for platform admins (docs/adr/0055). */
const admins = new Set<string>();
let lookupDown = false;
let h: IdentityHarness;
let identity: IdentityPort;

beforeAll(async () => {
  h = await startIdentity();
  identity = h.build({
    isPlatformAdmin: (userId) =>
      lookupDown
        ? Promise.reject(new Error("lookup unavailable"))
        : Promise.resolve(admins.has(userId)),
  });
}, 180_000);

afterAll(async () => {
  await h.close();
});

async function person(admin = true) {
  const email = `staff-${randomBytes(6).toString("hex")}@example.test`;
  await signUpVerified(h, email);
  const jar = await signedInJar(h, email);
  const session = await identity.getSession(jar.sessionHeaders());
  if (!session) throw new Error("no session");
  if (admin) admins.add(session.userId);
  return { email, jar, userId: session.userId, sessionId: session.sessionId };
}

/** What scripts/passkey-permit.mts writes: one user, one of their sessions. */
const permit = (user: { userId: string; sessionId: string }, minutes = 15) =>
  h.adminPool.query(
    `insert into identity.passkey_permits (user_id, session_id, expires_at)
     values ($1, $2, now() + make_interval(mins => $3))
     on conflict (user_id) do update set session_id = excluded.session_id, expires_at = excluded.expires_at`,
    [user.userId, user.sessionId, minutes],
  );

const count = async (table: "passkeys" | "passkey_permits", userId: string): Promise<number> =>
  Number(
    (
      await h.adminPool.query<{ n: string }>(
        `select count(*) n from identity.${table} where user_id = $1`,
        [userId],
      )
    ).rows[0]?.n,
  );

const audited = async (userId: string, action: string) =>
  (
    await h.adminPool.query<Record<string, unknown>>(
      `select tenant_id, actor_type, actor_id, action, entity, entity_id, after from audit.audit_log
       where actor_id = $1 and action = $2`,
      [userId, action],
    )
  ).rows;
const permitUses = (userId: string) => audited(userId, "identity.passkey_permit.used");
const passkeysAdded = (userId: string) => audited(userId, "identity.admin_passkey.added");

const options = (jar: CookieJar) =>
  call(identity, "GET", "/passkey/generate-register-options", { jar });

/** Options taken now; the returned function sends the registration. */
async function prepare(jar: CookieJar, authenticator = new SoftAuthenticator(RP_ID, ORIGIN)) {
  const res = await options(jar);
  expect(res.status).toBe(200);
  const { challenge } = (await res.json()) as { challenge: string };
  // Its own cookie jar, so two pending registrations keep their own challenge.
  const pending = new CookieJar();
  pending.absorb(
    new Response(null, {
      headers: jar
        .header()
        .split("; ")
        .map((pair): [string, string] => ["set-cookie", pair]),
    }),
  );
  return (body: Record<string, unknown> = {}) =>
    call(identity, "POST", "/passkey/verify-registration", {
      body: { response: authenticator.register(challenge), name: "Key", ...body },
      jar: pending,
    });
}

const register = async (jar: CookieJar, body?: Record<string, unknown>) =>
  (await prepare(jar))(body);

async function passkeySignIn(authenticator: SoftAuthenticator): Promise<CookieJar> {
  const jar = new CookieJar();
  const res = await call(identity, "GET", "/passkey/generate-authenticate-options", { jar });
  const { challenge } = (await res.json()) as { challenge: string };
  const verified = await call(identity, "POST", "/passkey/verify-authentication", {
    body: { response: authenticator.assert(challenge) },
    jar,
  });
  expect(verified.status).toBe(200);
  return jar;
}

/** An admin with one passkey, signed in with it. */
async function enrolled() {
  const user = await person();
  await permit(user);
  const authenticator = new SoftAuthenticator(RP_ID, ORIGIN);
  expect((await (await prepare(user.jar, authenticator))()).status).toBe(200);
  const jar = await passkeySignIn(authenticator);
  return { ...user, passkeyJar: jar };
}

describe("passkey enrolment for platform admins", () => {
  it("refuses a password session without a permit, at both steps", async () => {
    const user = await person();
    expect((await options(user.jar)).status).toBe(403);

    // Options taken while a permit was live do not carry over once it is gone.
    await permit(user);
    const send = await prepare(user.jar);
    await h.adminPool.query("delete from identity.passkey_permits where user_id = $1", [
      user.userId,
    ]);
    expect((await send()).status).toBe(403);
    expect(await count("passkeys", user.userId)).toBe(0);
  });

  it("allows another passkey after a recent passkey sign-in, without using a permit", async () => {
    const user = await enrolled();
    await permit(user);
    expect((await register(user.passkeyJar)).status).toBe(200);
    expect(await count("passkeys", user.userId)).toBe(2);
    expect(await count("passkey_permits", user.userId)).toBe(1);
    const session = await identity.getSession(user.passkeyJar.sessionHeaders());
    const newest = await h.adminPool.query<{ id: string }>(
      "select id from identity.passkeys where user_id = $1 order by created_at desc limit 1",
      [user.userId],
    );
    expect(await passkeysAdded(user.userId)).toEqual([
      {
        tenant_id: "00000000-0000-7000-8000-000000000000",
        actor_type: "user",
        actor_id: user.userId,
        action: "identity.admin_passkey.added",
        entity: "identity.passkey",
        entity_id: newest.rows[0]?.id,
        after: { sessionId: session?.sessionId },
      },
    ]);
  });

  it("records an added passkey only for a session its owner signed in to with a passkey", async () => {
    const user = await enrolled();
    const other = await enrolled();
    const passkey = await h.adminPool.query<{ id: string }>(
      "select id from identity.passkeys where user_id = $1",
      [user.userId],
    );
    const theirs = await identity.getSession(other.passkeyJar.sessionHeaders());
    // Another person's session, and the owner's own password session.
    for (const sessionId of [theirs?.sessionId, user.sessionId]) {
      await expect(
        h.adminPool.query("select identity.record_admin_passkey($1, $2)", [
          passkey.rows[0]?.id,
          sessionId,
        ]),
      ).rejects.toThrow("query returned no rows");
    }
    expect(await passkeysAdded(user.userId)).toEqual([]);
  });

  it("stores no admin passkey when its audit row cannot be written", async () => {
    const user = await enrolled();
    const send = await prepare(user.passkeyJar);
    const fn = "function identity.record_admin_passkey(uuid, uuid)";
    await h.adminPool.query(`revoke execute on ${fn} from wb_identity`);
    try {
      expect((await send()).status).toBeGreaterThanOrEqual(500);
    } finally {
      await h.adminPool.query(`grant execute on ${fn} to wb_identity`);
    }
    expect(await count("passkeys", user.userId)).toBe(1);
  });

  it("refuses a permit made for another session of the same user, at both steps", async () => {
    const user = await person();
    const other = await signedInJar(h, user.email);
    const otherId = (await identity.getSession(other.sessionHeaders()))?.sessionId;
    await permit(user);
    const early = await options(other);
    expect(early.status).toBe(403);
    // What the person reads to the operator.
    expect(await early.json()).toMatchObject({
      code: "PASSKEY_PERMIT_REQUIRED",
      sessionId: otherId,
    });

    // Options taken by the permitted session do not help the other one, nor does a permit that moved.
    const send = await prepare(user.jar);
    await permit({ userId: user.userId, sessionId: String(otherId) });
    expect((await send()).status).toBe(403);
    expect(await count("passkeys", user.userId)).toBe(0);
    await permit(user);
    expect((await register(user.jar)).status).toBe(200);
  });

  it("refuses once the passkey sign-in is over 60 minutes old", async () => {
    const user = await enrolled();
    const send = await prepare(user.passkeyJar);
    await h.adminPool.query(
      "update identity.passkey_verifications set verified_at = now() - interval '61 minutes' where user_id = $1",
      [user.userId],
    );
    expect((await send()).status).toBe(403);
    expect((await options(user.passkeyJar)).status).toBe(403);
    expect(await count("passkeys", user.userId)).toBe(1);
  });

  it("lets a permit enrol exactly one passkey", async () => {
    const user = await person();
    await permit(user);
    expect((await register(user.jar)).status).toBe(200);
    expect(await count("passkey_permits", user.userId)).toBe(0);
    expect((await options(user.jar)).status).toBe(403);
    expect(await count("passkeys", user.userId)).toBe(1);
    expect(await permitUses(user.userId)).toEqual([
      {
        tenant_id: "00000000-0000-7000-8000-000000000000",
        actor_type: "user",
        actor_id: user.userId,
        action: "identity.passkey_permit.used",
        entity: "identity.passkey_permit",
        entity_id: user.userId,
        after: { sessionId: user.sessionId },
      },
    ]);
    expect(await passkeysAdded(user.userId)).toEqual([]);
  });

  it("does not record a permit as used when its user is deleted", async () => {
    const user = await person();
    await permit(user);
    await h.adminPool.query("delete from identity.users where id = $1", [user.userId]);
    expect(await count("passkey_permits", user.userId)).toBe(0);
    expect(await permitUses(user.userId)).toEqual([]);
  });

  it("refuses an expired permit, also one that expires after the options step", async () => {
    const user = await person();
    await permit(user);
    const send = await prepare(user.jar);
    await permit(user, -1);
    expect((await send()).status).toBe(403);
    expect((await options(user.jar)).status).toBe(403);
    expect(await count("passkeys", user.userId)).toBe(0);
  });

  it("refuses a permit made for another user", async () => {
    const [user, other] = [await person(), await person()];
    await permit(other);
    expect((await options(user.jar)).status).toBe(403);
    expect(await count("passkey_permits", other.userId)).toBe(1);
  });

  it("stores one passkey when two registrations use the same permit at once", async () => {
    const user = await person();
    await permit(user);
    const sends = [await prepare(user.jar), await prepare(user.jar)];
    const statuses = (await Promise.all(sends.map((send) => send()))).map((r) => r.status);
    expect(statuses.sort()).toEqual([200, 403]);
    expect(await count("passkeys", user.userId)).toBe(1);
  });

  it("keeps the permit when a registration fails", async () => {
    const user = await person();
    await permit(user);
    const res = await options(user.jar);
    await res.json();
    const bad = await call(identity, "POST", "/passkey/verify-registration", {
      body: { response: new SoftAuthenticator(RP_ID, ORIGIN).register("wrong"), name: "Key" },
      jar: user.jar,
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(await count("passkey_permits", user.userId)).toBe(1);

    // A failure while storing: the same credential id twice.
    const authenticator = new SoftAuthenticator(RP_ID, ORIGIN);
    await h.adminPool.query(
      "create unique index passkeys_name_once on identity.passkeys (name) where name = 'Taken'",
    );
    const holder = await person(false);
    expect((await register(holder.jar, { name: "Taken" })).status).toBe(200);
    const failed = await (await prepare(user.jar, authenticator))({ name: "Taken" });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(await count("passkey_permits", user.userId)).toBe(1);
    expect(await permitUses(user.userId)).toEqual([]);
    await h.adminPool.query("drop index identity.passkeys_name_once");
  });

  it("uses one permit once also when registration is asked to create a session", async () => {
    const user = await person();
    await permit(user);
    const sends = [await prepare(user.jar), await prepare(user.jar)];
    const statuses = (await Promise.all(sends.map((send) => send({ createSession: true })))).map(
      (r) => r.status,
    );
    expect(statuses.sort()).toEqual([200, 403]);
    expect(await count("passkeys", user.userId)).toBe(1);
  });

  it("leaves everyone else as before", async () => {
    const user = await person(false);
    expect((await register(user.jar)).status).toBe(200);
    expect((await register(user.jar)).status).toBe(200);
    expect(await count("passkeys", user.userId)).toBe(2);
    expect(await passkeysAdded(user.userId)).toEqual([]);
  });

  it("enrols nothing when the role cannot be looked up", async () => {
    const user = await person(false);
    const send = await prepare(user.jar);
    lookupDown = true;
    try {
      expect((await options(user.jar)).status).toBeGreaterThanOrEqual(500);
      expect((await send()).status).toBeGreaterThanOrEqual(500);
    } finally {
      lookupDown = false;
    }
    expect(await count("passkeys", user.userId)).toBe(0);
  });

  it("lets the identity role read and use permits, never create them", async () => {
    const can = async (role: string, privilege: string) =>
      (
        await h.adminPool.query<{ ok: boolean }>(
          "select has_table_privilege($1, 'identity.passkey_permits', $2) ok",
          [role, privilege],
        )
      ).rows[0]?.ok;
    expect(await can("wb_identity", "SELECT")).toBe(true);
    expect(await can("wb_identity", "DELETE")).toBe(true);
    for (const privilege of ["INSERT", "UPDATE", "TRUNCATE"]) {
      expect(await can("wb_identity", privilege), privilege).toBe(false);
    }
    const audit = await h.adminPool.query<{ ok: boolean }>(
      "select has_any_column_privilege('wb_identity', 'audit.audit_log', 'SELECT, INSERT, UPDATE') ok",
    );
    expect(audit.rows).toEqual([{ ok: false }]);
    for (const role of [
      "wb_app",
      "wb_worker",
      "wb_chainer",
      "wb_platform",
      "wb_store_mcp",
      "wb_platform_mcp",
    ]) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        expect(await can(role, privilege), `${role} ${privilege}`).toBe(false);
      }
    }
  });
});
