/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appFor, call, consent, mk, seedStats, setup, teardown } from "./campaign-fixtures.ts";

import type { Env } from "./campaign-fixtures.ts";

const T1 = uuidv7();
const T2 = uuidv7();
let e: Env;
beforeAll(async () => {
  e = await setup();
});
afterAll(() => teardown(e));

interface Seg {
  recencyDays: number | null;
  minFrequency: number | null;
  minMonetaryMinor: number | null;
  groupId: string | null;
}
const noSeg: Seg = { recencyDays: null, minFrequency: null, minMonetaryMinor: null, groupId: null };
const draft = (app: ReturnType<typeof appFor>, segment: Partial<Seg> = {}) =>
  call(app, "POST", "/campaigns", {
    name: "Spring",
    subject: "Hello",
    body: "Plain text body",
    segment: { ...noSeg, ...segment },
  });
const audience = async (app: ReturnType<typeof appFor>, id: string) =>
  (await call(app, "GET", `/campaigns/${id}/audience`)).body.count as number;

describe("campaign lifecycle", () => {
  it("creates a draft, lists newest first, patches while draft, queues once", async () => {
    const app = appFor(e.app, T1);
    const r = await draft(app, { recencyDays: 30 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      name: "Spring",
      subject: "Hello",
      body: "Plain text body",
      segment: { recencyDays: 30, minFrequency: null, minMonetaryMinor: null, groupId: null },
      status: "draft",
      queuedAt: null,
      sentAt: null,
      sentCount: 0,
      skippedCount: 0,
      failedCount: 0,
    });
    const id = r.body.id as string;
    const second = await draft(app);
    const list = await call(app, "GET", "/campaigns");
    expect((list.body.items as { id: string }[]).map((c) => c.id)).toEqual([second.body.id, id]);

    const p = await call(app, "PATCH", `/campaigns/${id}`, {
      subject: "New subject",
      segment: { minFrequency: 2, recencyDays: null },
    });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({
      name: "Spring",
      subject: "New subject",
      segment: { recencyDays: null, minFrequency: 2 },
    });

    const s = await call(app, "POST", `/campaigns/${id}/send`, {});
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ status: "queued" });
    expect(s.body.queuedAt).not.toBeNull();
    expect((await call(app, "POST", `/campaigns/${id}/send`, {})).status).toBe(409);
    expect((await call(app, "PATCH", `/campaigns/${id}`, { name: "Late" })).status).toBe(409);
  });

  it("validates input: subject line breaks, ranges, unknown group", async () => {
    const app = appFor(e.app, T1);
    const bad = (b: object) =>
      call(app, "POST", "/campaigns", { name: "n", subject: "s", body: "b", segment: noSeg, ...b });
    expect((await bad({ subject: "a\nb" })).status).toBe(422);
    expect((await bad({ body: "" })).status).toBe(422);
    expect((await bad({ segment: { ...noSeg, recencyDays: 0 } })).status).toBe(422);
    expect((await bad({ segment: { ...noSeg, minFrequency: 0 } })).status).toBe(422);
    expect((await bad({ segment: { ...noSeg, groupId: uuidv7() } })).status).toBe(422);
  });

  it("writes audit and outbox rows with ids only", async () => {
    const app = appFor(e.app, T1);
    const id = (await draft(app)).body.id as string;
    await call(app, "POST", `/campaigns/${id}/send`, {});
    const audit = await e.admin.query(
      "select action from audit.audit_log where tenant_id = $1 and entity_id = $2 order by action",
      [T1, id],
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      "customers.campaign.created",
      "customers.campaign.queued",
    ]);
    const ob = await e.admin.query(
      "select payload from infra.outbox where tenant_id = $1 and type = 'customers.campaign.queued' and payload->>'subject' = $2",
      [T1, `campaign/${id}`],
    );
    expect(ob.rows).toHaveLength(1);
    expect(ob.rows[0].payload.data).toEqual({ campaignId: id });
  });

  it("is a 404 across tenants and for unknown ids; readers cannot write", async () => {
    const id = (await draft(appFor(e.app, T1))).body.id as string;
    const other = appFor(e.app, T2);
    expect((await call(other, "PATCH", `/campaigns/${id}`, { name: "x" })).status).toBe(404);
    expect((await call(other, "POST", `/campaigns/${id}/send`, {})).status).toBe(404);
    expect((await call(other, "GET", `/campaigns/${id}/audience`)).status).toBe(404);
    expect((await call(other, "GET", "/campaigns")).body.items).toEqual([]);
    expect((await call(other, "POST", `/campaigns/${uuidv7()}/send`, {})).status).toBe(404);
    const viewer = appFor(e.app, T1, "viewer");
    expect((await call(viewer, "GET", "/campaigns")).status).toBe(200);
    expect((await draft(viewer)).status).toBe(404);
    expect((await call(viewer, "POST", `/campaigns/${id}/send`, {})).status).toBe(404);
  });

  it("replays an idempotent create", async () => {
    const app = appFor(e.app, T1);
    const key = `k-${uuidv7()}`;
    const body = { name: "Idem", subject: "s", body: "b", segment: noSeg };
    const a = await call(app, "POST", "/campaigns", body, key);
    const b = await call(app, "POST", "/campaigns", body, key);
    expect(b.body).toEqual(a.body);
  });
});

describe("campaign audience", () => {
  it("honours consent (latest wins), email, erasure and merge", async () => {
    const T = uuidv7();
    const app = appFor(e.app, T);
    const id = (await draft(app)).body.id as string;
    expect(await audience(app, id)).toBe(0);

    const granted = await mk(app, { displayName: "Aud Granted", email: "a1@example.test" });
    await consent(app, granted, true);
    const revoked = await mk(app, { displayName: "Aud Revoked", email: "a2@example.test" });
    await consent(app, revoked, true);
    await consent(app, revoked, false);
    const regranted = await mk(app, { displayName: "Aud Regranted", email: "a3@example.test" });
    await consent(app, regranted, false);
    await consent(app, regranted, true);
    await mk(app, { displayName: "Aud None", email: "a4@example.test" });
    const noEmail = await mk(app, { displayName: "Aud NoEmail" });
    await consent(app, noEmail, true);
    const erased = await mk(app, { displayName: "Aud Erased", email: "a5@example.test" });
    await consent(app, erased, true);
    await call(app, "POST", `/${erased}/erase`, {});
    const loyaltyOnly = await mk(app, { displayName: "Aud Loyalty", email: "a6@example.test" });
    await call(app, "POST", `/${loyaltyOnly}/consents`, { purpose: "loyalty", granted: true });
    expect(await audience(app, id)).toBe(2); // granted + regranted

    // merge: the tombstone leaves, its consent follows the person
    const src = await mk(app, { displayName: "Aud Src", email: "a7@example.test" });
    await consent(app, src, true);
    expect(await audience(app, id)).toBe(3);
    expect((await call(app, "POST", `/${src}/merge`, { intoId: granted })).status).toBe(200);
    expect(await audience(app, id)).toBe(2);
  });

  it("filters by group, recency, frequency and monetary", async () => {
    const T = uuidv7();
    const app = appFor(e.app, T);
    const g = await call(app, "POST", "/groups", { name: "VIP" });
    const day = 86_400_000;
    const mkc = async (n: string, stats?: Parameters<typeof seedStats>[3], groupId?: string) => {
      const id = await mk(app, {
        displayName: n,
        email: `${n}@example.test`,
        ...(groupId ? { groupId } : {}),
      });
      await consent(app, id, true);
      if (stats) await seedStats(e.admin, T, id, stats);
      return id;
    };
    await mkc(
      "recent",
      { lastSaleAt: new Date(Date.now() - 5 * day), count: 5, monetary: 50_000 },
      g.body.id,
    );
    await mkc("old", { lastSaleAt: new Date(Date.now() - 100 * day), count: 1, monetary: 100 });
    await mkc("never");
    const seg = async (s: Record<string, unknown>) => {
      const c = await draft(app, s);
      return audience(app, c.body.id);
    };
    expect(await seg({})).toBe(3);
    expect(await seg({ groupId: g.body.id })).toBe(1);
    expect(await seg({ recencyDays: 30 })).toBe(1);
    expect(await seg({ recencyDays: 365 })).toBe(2);
    expect(await seg({ minFrequency: 2 })).toBe(1);
    expect(await seg({ minMonetaryMinor: 100 })).toBe(2);
    expect(await seg({ minMonetaryMinor: 50_001 })).toBe(0);
    expect(await seg({ recencyDays: 365, minFrequency: 1, minMonetaryMinor: 1000 })).toBe(1);
  });
});
