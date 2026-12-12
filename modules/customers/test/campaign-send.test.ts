/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/restrict-template-expressions -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runCampaignSends } from "../src/index.ts";

import {
  appFor,
  call,
  consent,
  mk,
  seedStats,
  setup,
  teardown,
  workerCrypto,
} from "./campaign-fixtures.ts";

import type { Env } from "./campaign-fixtures.ts";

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

interface Mail {
  to: string;
  subject: string;
  text: string;
}
function harness(
  over: {
    failTo?: string;
    retryableTo?: string;
    onSend?: (to: string) => Promise<unknown>;
    now?: () => Date;
    batch?: number;
  } = {},
) {
  const sent: Mail[] = [];
  const logs: string[] = [];
  const logger = {
    info: (o: object, m?: string) => logs.push(JSON.stringify({ ...o, m })),
    error: (o: object, m?: string) => logs.push(JSON.stringify({ ...o, m })),
  };
  const run = () =>
    runCampaignSends({
      pool: e.worker,
      crypto: workerCrypto(e.worker),
      mailer: {
        send: async (m) => {
          await over.onSend?.(m.to);
          if (m.to === over.retryableTo)
            throw Object.assign(new Error("daily_limit"), { retryable: true });
          if (m.to === over.failTo) return Promise.reject(new Error(`smtp refused ${m.to}`));
          sent.push(m);
        },
      },
      ids: { uuidv7 },
      now: over.now ?? (() => new Date()),
      ...(over.batch === undefined ? {} : { batch: over.batch }),
      logger,
    });
  return { sent, logs, run };
}

async function tenantWith(n: number) {
  const T = uuidv7();
  const app = appFor(e.app, T);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = await mk(app, {
      displayName: `Send ${String(i)}`,
      email: `c${String(i)}@example.test`,
    });
    await consent(app, id, true);
    ids.push(id);
  }
  return { T, app, ids };
}
const queue = async (app: ReturnType<typeof appFor>, segment = noSeg) => {
  const c = await call(app, "POST", "/campaigns", {
    name: "Promo",
    subject: "Sale this week",
    body: "Everything is cheaper.",
    segment,
  });
  await call(app, "POST", `/campaigns/${c.body.id}/send`, {});
  return c.body.id as string;
};
const get = async (app: ReturnType<typeof appFor>, id: string) =>
  (await call(app, "GET", "/campaigns")).body.items.find((c: { id: string }) => c.id === id);

describe("campaign send job", () => {
  it("sends once per customer across pages; a re-run sends nothing; footer and counts", async () => {
    const { T, app, ids } = await tenantWith(5);
    const id = await queue(app);
    const h = harness({ batch: 2 });
    expect(await h.run()).toBe(5);
    expect(h.sent.map((m) => m.to).sort()).toEqual(ids.map((_, i) => `c${String(i)}@example.test`));
    expect(h.sent[0]).toMatchObject({ subject: "Sale this week" });
    expect(h.sent[0]?.text).toContain("Everything is cheaper.");
    expect(h.sent[0]?.text).toMatch(/contact the store/);
    const c = await get(app, id);
    expect(c).toMatchObject({ status: "sent", sentCount: 5, failedCount: 0, skippedCount: 0 });
    expect(c.sentAt).not.toBeNull();
    expect(await h.run()).toBe(0);
    expect(h.sent).toHaveLength(5);
    const d = await e.admin.query(
      "select status, count(*)::int as n from customers.campaign_deliveries where tenant_id = $1 group by status",
      [T],
    );
    expect(d.rows).toEqual([{ status: "sent", n: 5 }]);
  });

  it("excludes revoked consent and counts them skipped; emits the sent event with counts only", async () => {
    const { T, app, ids } = await tenantWith(3);
    await consent(app, String(ids[0]), false);
    const id = await queue(app);
    // skipped counts segment members that were not mailed; stats rows are not needed for an unlimited segment
    for (const c of ids) await seedStats(e.admin, T, c);
    const h = harness();
    expect(await h.run()).toBe(2);
    expect(h.sent.map((m) => m.to)).not.toContain("c0@example.test");
    const ob = await e.admin.query(
      "select payload from infra.outbox where tenant_id = $1 and type = 'customers.campaign.sent'",
      [T],
    );
    expect(ob.rows).toHaveLength(1);
    expect(ob.rows[0].payload.data).toEqual({
      campaignId: id,
      sentCount: 2,
      skippedCount: 1,
      failedCount: 0,
    });
    expect(JSON.stringify(ob.rows[0].payload)).not.toContain("example.test");
  });

  it("counts a failed send, never retries it, and keeps addresses out of logs", async () => {
    const { app } = await tenantWith(3);
    const id = await queue(app);
    const h = harness({ failTo: "c1@example.test" });
    expect(await h.run()).toBe(2);
    expect(await get(app, id)).toMatchObject({ status: "sent", sentCount: 2, failedCount: 1 });
    expect(await h.run()).toBe(0);
    expect(h.logs.join("\n")).not.toContain("example.test");
    expect(h.logs.join("\n")).toContain("campaign delivery failed");
  });

  it("skips a customer who withdrew consent after the page was claimed", async () => {
    const { app, ids } = await tenantWith(3);
    const id = await queue(app);
    const h = harness({
      onSend: (to) =>
        to === "c0@example.test" ? consent(app, String(ids[2]), false) : Promise.resolve(),
    });
    expect(await h.run()).toBe(2);
    expect(h.sent.map((m) => m.to)).not.toContain("c2@example.test");
    expect(await get(app, id)).toMatchObject({
      status: "sent",
      sentCount: 2,
      failedCount: 0,
      skippedCount: 1,
    });
  });

  it("a retryable mail error stops the run and leaves the rest retryable", async () => {
    const { app } = await tenantWith(3);
    const id = await queue(app);
    expect(await harness({ retryableTo: "c1@example.test" }).run()).toBe(1);
    expect(await get(app, id)).toMatchObject({ status: "sending", sentCount: 1, failedCount: 0 });
    const h = harness();
    expect(await h.run()).toBe(2);
    expect(await get(app, id)).toMatchObject({ status: "sent", sentCount: 3, failedCount: 0 });
  });

  it("pages by keyset: a small batch still reaches everyone once", async () => {
    const { app } = await tenantWith(5);
    const id = await queue(app);
    const h = harness({ batch: 2 });
    expect(await h.run()).toBe(5);
    expect(new Set(h.sent.map((m) => m.to)).size).toBe(5);
    expect(await get(app, id)).toMatchObject({ status: "sent", sentCount: 5 });
  });

  it("never resends a pending row left by a crash; a stale one becomes failed", async () => {
    const { T, app, ids } = await tenantWith(2);
    const id = await queue(app);
    const t0 = new Date("2026-06-01T10:00:00.000Z");
    // crash after the claim, before the send: customer 0 has a pending row
    await e.admin.query(
      `insert into customers.campaign_deliveries (tenant_id, id, campaign_id, customer_id, status, created_at)
       values ($1, $2, $3, $4, 'pending', $5)`,
      [T, uuidv7(), id, ids[0], t0],
    );
    // fresh pending: not resent, campaign stays 'sending'
    const fresh = harness({ now: () => new Date(t0.getTime() + 60_000) });
    expect(await fresh.run()).toBe(1);
    expect(fresh.sent.map((m) => m.to)).toEqual(["c1@example.test"]);
    expect(await get(app, id)).toMatchObject({ status: "sending", sentCount: 1, failedCount: 0 });
    // after 10 minutes it is failed, never sent, and the campaign completes
    const later = harness({ now: () => new Date(t0.getTime() + 11 * 60_000) });
    expect(await later.run()).toBe(0);
    expect(later.sent).toEqual([]);
    expect(await get(app, id)).toMatchObject({ status: "sent", sentCount: 1, failedCount: 1 });
  });

  it("applies the segment and leaves other tenants' campaigns alone", async () => {
    const a = await tenantWith(2);
    const b = await tenantWith(1);
    await seedStats(e.admin, a.T, String(a.ids[0]), { count: 3 });
    const ida = await queue(a.app, { ...noSeg, minFrequency: 2 });
    const draftB = await call(b.app, "POST", "/campaigns", {
      name: "n",
      subject: "s",
      body: "b",
      segment: noSeg,
    });
    const h = harness();
    expect(await h.run()).toBe(1);
    expect(h.sent.map((m) => m.to)).toEqual(["c0@example.test"]);
    expect(await get(a.app, ida)).toMatchObject({ status: "sent", sentCount: 1 });
    expect(await get(b.app, draftB.body.id)).toMatchObject({ status: "draft" });
  });
});

describe("worker discovery", () => {
  it("gives a bare wb_worker query no campaigns; the discovery function returns ids only", async () => {
    const a = await tenantWith(1);
    const id = await queue(a.app, noSeg);
    const all = await e.admin.query<{ n: number }>(
      "select count(*)::int as n from customers.campaigns",
    );
    expect(all.rows[0]?.n).toBeGreaterThan(0);
    const bare = await e.worker.query<{ n: number }>(
      "select count(*)::int as n from customers.campaigns",
    );
    expect(bare.rows[0]?.n).toBe(0);
    const open = await e.worker.query<{ tenant_id: string; id: string }>(
      "select tenant_id, id from customers.open_campaigns(100)",
    );
    expect(open.rows).toContainEqual({ tenant_id: a.T, id });
    const capped = await e.worker.query("select * from customers.open_campaigns(5000)");
    expect(capped.rows).toHaveLength(0);
  });
});
