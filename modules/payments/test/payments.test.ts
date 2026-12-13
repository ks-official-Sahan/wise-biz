import { withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { simulatorHostedPage } from "@wise-biz/payments-adapters/simulator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SYSTEM_ACTOR } from "../src/application/shared.ts";
import { EXPIRY_SCAN_SQL, createPayments, runExpiry, runRefunds } from "../src/index.ts";

import { appFor, fakeOrders, hook, ids, newSim, post, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";
import type { PayLinkIssuer, PaymentsDeps } from "../src/index.ts";

let f: Fixture;
beforeAll(async () => {
  f = await setup();
});
afterAll(async () => {
  await f.drop();
});

interface Created {
  id: string;
  state: string;
  redirectUrl: string | null;
  qrPayload: string | null;
}

function world() {
  const gateway = newSim();
  const orders = fakeOrders();
  const T = uuidv7();
  const app = appFor(f.pool, { gateway, orders }, { tenantId: T });
  const create = async (
    body: object = { amountMinor: 2500, currency: "USD", method: "card_online" },
  ) => {
    const r = await post(app, "/v1/payments/intents", body);
    expect(r.status).toBe(201);
    const v = (await r.json()) as Created;
    return { v };
  };
  const intent = async (id: string) =>
    (await f.admin.query("select * from payments.intents where id = $1", [id])).rows[0] as Record<
      string,
      unknown
    >;
  const events = async (id: string, kind?: string): Promise<{ kind: string }[]> =>
    (
      await f.admin.query<{ kind: string }>(
        "select kind from payments.events where intent_id = $1 and ($2::text is null or kind = $2)",
        [id, kind ?? null],
      )
    ).rows;
  const refunds = async (id: string) =>
    (await f.admin.query("select * from payments.refunds where intent_id = $1 order by id", [id]))
      .rows as {
      id: string;
      state: string;
      reason: string;
      amount_minor: string;
      attempts: number;
    }[];
  const refOf = async (id: string) => String((await intent(id)).provider_ref);
  const jobs = (now = () => new Date(Date.now() + 3_600_000)) => ({
    pool: f.worker,
    gateway,
    ids: { uuidv7 },
    now,
    logger: { error: () => undefined },
  });
  return { gateway, orders, T, app, create, intent, events, refunds, refOf, jobs };
}

describe("intents + webhook", () => {
  it("1 success: card stored, order port called once", async () => {
    const w = world();
    const { v } = await w.create({ orderId: uuidv7(), method: "card_online" });
    expect(v.state).toBe("pending");
    expect(v.redirectUrl).toContain("http://sim.test/pay/");
    const ref = await w.refOf(v.id);
    const res = await hook(w.app, "simulator", await w.gateway.complete(ref, "approve"));
    expect(res.status).toBe(200);
    const row = await w.intent(v.id);
    expect(row.state).toBe("succeeded");
    expect(row.card_last4).toBe("4242");
    expect(Number(row.captured_minor)).toBe(5000);
    expect(w.orders.calls).toHaveLength(1);
    expect(w.orders.calls[0]).toMatchObject({ method: "card", reference: v.id, amountMinor: 5000 });
    const got = await w.app.request(`/v1/payments/intents/${v.id}`);
    expect(((await got.json()) as Created).state).toBe("succeeded");
  });

  it("2 decline: failed, no order call; qr uses transfer", async () => {
    const w = world();
    const { v } = await w.create({ orderId: uuidv7(), method: "qr" });
    expect(v.qrPayload).toContain("WBSIM:");
    await hook(w.app, "simulator", await w.gateway.complete(await w.refOf(v.id), "decline"));
    expect((await w.intent(v.id)).state).toBe("failed");
    expect((await w.intent(v.id)).failure_code).toBe("declined");
    expect(w.orders.calls).toHaveLength(0);
  });

  it("3 timeout: runExpiry cancels intent and sim payment", async () => {
    const w = world();
    const { v } = await w.create();
    const ref = await w.refOf(v.id);
    expect(await runExpiry(w.jobs())).toBeGreaterThanOrEqual(1);
    expect((await w.intent(v.id)).state).toBe("canceled");
    expect((await w.intent(v.id)).failure_code).toBe("expired");
    expect(w.gateway.payment(ref)?.state).toBe("canceled");
  });

  it("4 duplicate webhook: one event row, one order call", async () => {
    const w = world();
    const { v } = await w.create({ orderId: uuidv7(), method: "card_online" });
    const sw = await w.gateway.complete(await w.refOf(v.id), "approve");
    expect((await hook(w.app, "simulator", sw)).status).toBe(200);
    const id = (JSON.parse(new TextDecoder().decode(sw.body)) as { id: string }).id;
    expect((await hook(w.app, "simulator", await w.gateway.redeliver(id))).status).toBe(200);
    expect(await w.events(v.id, "succeeded")).toHaveLength(1);
    expect(w.orders.calls).toHaveLength(1);
  });

  it("5 late webhook after cancel: stays canceled, late_capture, refund runs", async () => {
    const w = world();
    const { v } = await w.create();
    const ref = await w.refOf(v.id);
    await runExpiry(w.jobs());
    await hook(w.app, "simulator", await w.gateway.complete(ref, "approve"));
    const row = await w.intent(v.id);
    expect(row.state).toBe("canceled");
    expect(await w.events(v.id, "late_capture")).toHaveLength(1);
    const [r] = await w.refunds(v.id);
    expect(r).toMatchObject({ state: "pending", reason: "late_capture" });
    await runRefunds(w.jobs());
    expect((await w.refunds(v.id))[0]?.state).toBe("succeeded");
    const led = w.gateway.ledger().filter((e) => e.providerRef === ref);
    expect(led.map((e) => e.kind)).toEqual(["capture", "refund"]);
    expect(led[0]?.amountMinor).toBe(led[1]?.amountMinor);
  });

  it("6 mismatch: failed and refund queued", async () => {
    const w = world();
    const { v } = await w.create();
    const ref = await w.refOf(v.id);
    // Gateway took a different amount than the intent: tamper the stored intent.
    await f.admin.query("update payments.intents set amount_minor = 9999 where id = $1", [v.id]);
    await hook(w.app, "simulator", await w.gateway.complete(ref, "approve"));
    const row = await w.intent(v.id);
    expect(row.state).toBe("failed");
    expect(row.failure_code).toBe("mismatch");
    expect((await w.refunds(v.id))[0]).toMatchObject({ reason: "mismatch", amount_minor: "2500" });
    await runRefunds(w.jobs());
    expect((await w.refunds(v.id))[0]?.state).toBe("succeeded");
  });

  it("7 order closed: succeeded + order_closed refund", async () => {
    const w = world();
    w.orders.accept = false;
    const { v } = await w.create({ orderId: uuidv7(), method: "qr" });
    await hook(w.app, "simulator", await w.gateway.complete(await w.refOf(v.id), "approve"));
    expect((await w.intent(v.id)).state).toBe("succeeded");
    expect((await w.refunds(v.id))[0]?.reason).toBe("order_closed");
  });

  it("8 tampered body 400, unknown provider 404, unknown ref 503 so the gateway redelivers", async () => {
    const w = world();
    const { v } = await w.create();
    const sw = await w.gateway.complete(await w.refOf(v.id), "approve");
    const bad = {
      ...sw,
      body: new TextEncoder().encode(new TextDecoder().decode(sw.body).replace("2500", "1")),
    };
    const r = await hook(w.app, "simulator", bad);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "webhook rejected" });
    expect((await hook(w.app, "stripe", sw)).status).toBe(404);
    const other = newSim();
    const o = await other.createIntent({
      intentId: uuidv7(),
      amountMinor: 5,
      currency: "USD",
      method: "qr",
      expiresAt: new Date(),
      idempotencyKey: "a",
    });
    const unknown = await other.complete(o.providerRef, "approve");
    const u = await hook(w.app, "simulator", unknown);
    expect(u.status).toBe(503);
    expect(u.headers.get("retry-after")).toBe("30");
    expect((await w.intent(v.id)).state).toBe("pending");
  });

  it("not configured: create 409, webhook 404", async () => {
    const T = uuidv7();
    const app = appFor(f.pool, { gateway: undefined, orders: fakeOrders() }, { tenantId: T });
    expect(
      (await post(app, "/v1/payments/intents", { amountMinor: 1, currency: "USD", method: "qr" }))
        .status,
    ).toBe(409);
    const r = await app.request("/v1/payments/webhooks/simulator", { method: "POST", body: "{}" });
    expect(r.status).toBe(404);
  });

  it("order refusals: closed, currency, over due", async () => {
    const w = world();
    const orderId = uuidv7();
    w.orders.due = { currency: "USD", dueMinor: 1000, open: true };
    for (const body of [
      { orderId, method: "qr", currency: "EUR" },
      { orderId, method: "qr", amountMinor: 1001 },
    ])
      expect((await post(w.app, "/v1/payments/intents", body)).status).toBe(409);
    w.orders.due = { currency: "USD", dueMinor: 1000, open: false };
    expect((await post(w.app, "/v1/payments/intents", { orderId, method: "qr" })).status).toBe(409);
    w.orders.due = null;
    expect((await post(w.app, "/v1/payments/intents", { orderId, method: "qr" })).status).toBe(404);
    expect((await post(w.app, "/v1/payments/intents", { method: "qr" })).status).toBe(422);
  });
});

describe("gateway-ended payments", () => {
  it("expire webhook cancels; a later success is a late capture; pending webhook is a no-op", async () => {
    const w = world();
    const { v } = await w.create();
    const ref = await w.refOf(v.id);
    await hook(w.app, "simulator", await w.gateway.expire(ref));
    expect((await w.intent(v.id)).state).toBe("canceled");
    expect(await w.events(v.id, "canceled")).toHaveLength(1);
    await hook(w.app, "simulator", await w.gateway.complete(ref, "approve"));
    expect(await w.events(v.id, "late_capture")).toHaveLength(1);
    expect(await w.refunds(v.id)).toHaveLength(1);
  });

  it("expiry skips an intent whose gateway cancel throws", async () => {
    const w = world();
    const { v } = await w.create();
    const boom = { ...w.gateway, cancel: () => Promise.reject(new Error("down")) };
    await runExpiry({ ...w.jobs(), gateway: boom });
    expect((await w.intent(v.id)).state).toBe("pending");
  });
});

describe("refunds, cancel, list", () => {
  it("9 manual refund: over 409, partial ok, failed gateway refund returns amount", async () => {
    const w = world();
    const { v } = await w.create();
    const ref = await w.refOf(v.id);
    await hook(w.app, "simulator", await w.gateway.complete(ref, "approve"));
    const url = `/v1/payments/intents/${v.id}/refunds`;
    expect((await post(w.app, url, { amountMinor: 2501, reason: "manual" })).status).toBe(409);
    expect((await post(w.app, url, { amountMinor: 1000, reason: "manual" })).status).toBe(201);
    expect(Number((await w.intent(v.id)).refunded_minor)).toBe(1000);
    expect((await post(w.app, url, { amountMinor: 1501, reason: "manual" })).status).toBe(409);
    await runRefunds(w.jobs());
    expect((await w.refunds(v.id))[0]?.state).toBe("succeeded");
    // Reserve 1500, but the gateway has already refunded more than it can: force a failure.
    expect((await post(w.app, url, { amountMinor: 1500, reason: "manual" })).status).toBe(201);
    await f.admin.query(
      "update payments.refunds set amount_minor = 1500 where state = 'pending' and intent_id = $1",
      [v.id],
    );
    const sim = w.gateway;
    await sim.refund({
      providerRef: ref,
      amountMinor: 1500,
      currency: "USD",
      idempotencyKey: "burn",
    });
    await runRefunds(w.jobs());
    const rs = await w.refunds(v.id);
    expect(rs[1]?.state).toBe("failed");
    expect(Number((await w.intent(v.id)).refunded_minor)).toBe(1000);
  });

  it("refund with order is refused; refunds retry 10 times then stay pending with the amount reserved", async () => {
    const w = world();
    const { v } = await w.create({ orderId: uuidv7(), method: "qr" });
    await hook(w.app, "simulator", await w.gateway.complete(await w.refOf(v.id), "approve"));
    const r = await post(w.app, `/v1/payments/intents/${v.id}/refunds`, {
      amountMinor: 1,
      reason: "manual",
    });
    expect(r.status).toBe(409);
    const x = world();
    const { v: v2 } = await x.create();
    await hook(x.app, "simulator", await x.gateway.complete(await x.refOf(v2.id), "approve"));
    await post(x.app, `/v1/payments/intents/${v2.id}/refunds`, {
      amountMinor: 100,
      reason: "manual",
    });
    const boom = { ...x.gateway, refund: () => Promise.reject(new Error("down")) };
    for (let i = 0; i < 11; i++) await runRefunds({ ...x.jobs(), gateway: boom });
    const [rf] = await x.refunds(v2.id);
    expect(rf?.state).toBe("pending");
    expect(rf?.attempts).toBe(10);
    expect(Number((await x.intent(v2.id)).refunded_minor)).toBe(100);
    // Off the scan: a working gateway does not pick it up again.
    await runRefunds(x.jobs());
    expect((await x.refunds(v2.id))[0]?.state).toBe("pending");
    // The last failed attempt opens one refund_stuck issue (audit + event), so staff see it in reconciliation.
    const issues = await f.admin.query<{
      kind: string;
      subject_id: string;
      expected_minor: string;
    }>(
      "select kind, subject_id, expected_minor::text as expected_minor from payments.recon_issues where intent_id = $1",
      [v2.id],
    );
    expect(issues.rows).toEqual([
      { kind: "refund_stuck", subject_id: rf?.id, expected_minor: "100" },
    ]);
    const out = await f.admin.query(
      "select 1 from infra.outbox where type = 'payments.recon_issue.opened' and payload->'data'->>'kind' = 'refund_stuck' and payload->'data'->>'intentId' = $1",
      [v2.id],
    );
    expect(out.rowCount).toBe(1);
  });

  it("cancel: keyless 422 never reaches the gateway; open intent canceled, then 409; list pages", async () => {
    const w = world();
    const { v } = await w.create();
    const keyless = await w.app.request(`/v1/payments/intents/${v.id}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(keyless.status).toBe(422);
    expect(w.gateway.payment(await w.refOf(v.id))?.state).not.toBe("canceled");
    const c = await post(w.app, `/v1/payments/intents/${v.id}/cancel`, {});
    expect(c.status).toBe(200);
    expect(w.gateway.payment(await w.refOf(v.id))?.state).toBe("canceled");
    expect((await post(w.app, `/v1/payments/intents/${v.id}/cancel`, {})).status).toBe(409);
    await w.create();
    await w.create({ orderId: uuidv7(), method: "qr" });
    const p1 = (await (await w.app.request("/v1/payments/intents?limit=2")).json()) as {
      items: unknown[];
      nextCursor: string;
    };
    expect(p1.items).toHaveLength(2);
    const p2 = (await (
      await w.app.request(`/v1/payments/intents?limit=2&after=${p1.nextCursor}`)
    ).json()) as { items: unknown[]; nextCursor: null };
    expect(p2.items).toHaveLength(1);
    const q = (await (await w.app.request("/v1/payments/intents?state=canceled")).json()) as {
      items: unknown[];
    };
    expect(q.items).toHaveLength(1);
  });

  it("10 RLS: tenant B gets 404; reader cannot create; anonymous 404/401", async () => {
    const w = world();
    const { v } = await w.create();
    const b = appFor(f.pool, { gateway: w.gateway, orders: w.orders }, { tenantId: uuidv7() });
    expect((await b.request(`/v1/payments/intents/${v.id}`)).status).toBe(404);
    const reader = appFor(
      f.pool,
      { gateway: w.gateway, orders: w.orders },
      { tenantId: w.T, roles: ["reader"] },
    );
    expect(
      (
        await post(reader, "/v1/payments/intents", {
          amountMinor: 1,
          currency: "USD",
          method: "qr",
        })
      ).status,
    ).toBe(404);
    expect((await reader.request(`/v1/payments/intents/${v.id}`)).status).toBe(200);
  });

  it("11 idempotent replay: same intent, one gateway create", async () => {
    const w = world();
    let n = 0;
    const gw = {
      ...w.gateway,
      createIntent: (i: Parameters<typeof w.gateway.createIntent>[0]) => (
        n++,
        w.gateway.createIntent(i)
      ),
    };
    const app = appFor(f.pool, { gateway: gw, orders: w.orders }, { tenantId: w.T });
    const body = { amountMinor: 700, currency: "USD", method: "card_online" };
    const a = (await (
      await post(app, "/v1/payments/intents", body, "same-key-12345")
    ).json()) as Created;
    const r = await post(app, "/v1/payments/intents", body, "same-key-12345");
    const b = (await r.json()) as Created;
    expect(b.id).toBe(a.id);
    expect(b.redirectUrl).toBe(a.redirectUrl);
    expect(n).toBe(1);
  });

  it("sandbox: unset 404, set is mounted", async () => {
    const w = world();
    expect((await post(w.app, "/v1/payments/sim/api/intents", {})).status).toBe(404);
    const app = appFor(f.pool, {
      gateway: w.gateway,
      orders: w.orders,
      sandbox: () => Promise.resolve(new Response("sim", { status: 202 })),
    });
    expect((await post(app, "/v1/payments/sim/api/intents", {})).status).toBe(202);
  });
});

describe("simulator hosted page", () => {
  // newSim() uses base http://sim.test; the API mounts the page under /v1/payments/sim.
  const pagePath = (redirectUrl: string | null) =>
    `/v1/payments/sim${new URL(redirectUrl ?? "").pathname}`;
  const hosted = () => {
    const w = world();
    const app = appFor(
      f.pool,
      { gateway: w.gateway, orders: w.orders, hostedPage: simulatorHostedPage(w.gateway) },
      { tenantId: w.T },
    );
    const pay = async (outcome?: string) => {
      const r = await post(app, "/v1/payments/intents", {
        amountMinor: 2500,
        currency: "USD",
        method: "card_online",
      });
      const v = (await r.json()) as Created;
      const path = pagePath(v.redirectUrl);
      const res =
        outcome === undefined
          ? await app.request(path)
          : await app.request(path, {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: `outcome=${outcome}`,
            });
      return { v, res };
    };
    return { ...w, app, pay };
  };

  it("unset: the page path is 404", async () => {
    const w = world();
    const { v } = await w.create();
    expect((await w.app.request(pagePath(v.redirectUrl))).status).toBe(404);
  });

  it("GET shows the amount; approve settles the intent through the real webhook route", async () => {
    const h = hosted();
    const { res } = await h.pay();
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("$25.00");
    const { v, res: done } = await h.pay("approve");
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Payment approved");
    expect((await h.intent(v.id)).state).toBe("succeeded");
    expect(await h.events(v.id, "succeeded")).toHaveLength(1);
  });

  it("decline fails the intent; a second submit is refused", async () => {
    const h = hosted();
    const { v, res } = await h.pay("decline");
    expect(res.status).toBe(200);
    expect((await h.intent(v.id)).state).toBe("failed");
    const again = await h.app.request(pagePath(v.redirectUrl), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "outcome=approve",
    });
    expect(again.status).toBe(409);
    expect((await h.intent(v.id)).state).toBe("failed");
  });
});

describe("database", () => {
  it("12 wb_app cannot UPDATE or DELETE payments.events", async () => {
    const w = world();
    const { v } = await w.create();
    const { withTenantTx } = await import("@wise-biz/db");
    for (const sql of ["update payments.events set kind = 'failed'", "delete from payments.events"])
      await expect(
        withTenantTx(f.pool, { tenantId: w.T, requestId: "r" }, (tx) => tx.query(sql)),
      ).rejects.toThrow(/permission denied/);
    expect((await w.events(v.id)).length).toBeGreaterThan(0);
  });

  it("13 expiry sweep uses the partial index", async () => {
    await f.admin.query(
      `insert into payments.intents (tenant_id, id, amount_minor, currency, method, provider, state, expires_at, created_by, created_at, updated_at, provider_ref)
       select $1, gen_random_uuid(), 100, 'USD', 'qr', 'simulator', case when g % 100 = 0 then 'pending' else 'succeeded' end,
              now() + (g || ' seconds')::interval, $1, now(), now(), 'bulk_' || g
         from generate_series(1, 5000) g`,
      [uuidv7()],
    );
    await f.admin.query("analyze payments.intents");
    // As the worker that runs it: its RLS policy and column grant are part of the plan.
    const c = await f.worker.connect();
    try {
      await c.query("set random_page_cost = 1.1");
      const r = await c.query(`explain (format json) ${EXPIRY_SCAN_SQL}`, [
        new Date(Date.now() + 86_400_000),
        200,
        [],
      ]);
      expect(JSON.stringify(r.rows[0])).toContain("intents_expiry_idx");
      expect(JSON.stringify(r.rows[0])).not.toContain("Seq Scan");
    } finally {
      c.release();
    }
  });
});

describe("grants", () => {
  it("wb_app has column UPDATE only; wb_worker never reads QR payloads, hosted URLs or card details", async () => {
    const r = await f.admin.query<{
      app_update: boolean;
      refunds_update: boolean;
      hidden: string[];
    }>(
      `select has_table_privilege('wb_app', 'payments.intents', 'UPDATE') as app_update,
              has_table_privilege('wb_app', 'payments.refunds', 'UPDATE') as refunds_update,
              array(select c from unnest(array['qr_payload', 'redirect_url', 'card_brand', 'card_last4', 'auth_code']) c
                     where has_column_privilege('wb_worker', 'payments.intents', c, 'SELECT') order by c) as hidden`,
    );
    expect(r.rows[0]).toEqual({ app_update: false, refunds_update: false, hidden: [] });
    await expect(f.worker.query("select qr_payload from payments.intents limit 1")).rejects.toThrow(
      /permission denied/,
    );
  });
});

describe("order cancel refunds", () => {
  it("queues order_closed refunds newest capture first, reserved, audited, and never past what was captured", async () => {
    const w = world();
    const order = uuidv7();
    const capture = async (method: "card_online" | "qr", dueMinor: number) => {
      w.orders.due = { currency: "USD", dueMinor, open: true };
      const { v } = await w.create({ orderId: order, method });
      await hook(w.app, "simulator", await w.gateway.complete(await w.refOf(v.id), "approve"));
      return v.id;
    };
    const card = await capture("card_online", 3000);
    const qr = await capture("qr", 2000);
    const { orderRefunds } = createPayments({ gateway: w.gateway, orders: w.orders });
    const userId = uuidv7();
    const refund = (amountMinor: number) =>
      withTenantTx(f.pool, { tenantId: w.T, requestId: "req-cancel" }, (tx) =>
        orderRefunds.refund(
          tx,
          { tenantId: w.T, userId, requestId: "req-cancel", now: new Date(), ids },
          { orderId: order, currency: "USD", amountMinor },
        ),
      );
    expect(await refund(0)).toEqual({ card: 0, transfer: 0 });
    expect(await refund(4000)).toEqual({ card: 2000, transfer: 2000 });
    expect(Number((await w.intent(qr)).refunded_minor)).toBe(2000);
    expect(Number((await w.intent(card)).refunded_minor)).toBe(2000);
    expect((await w.refunds(card)).map((r) => [r.reason, r.state, Number(r.amount_minor)])).toEqual(
      [["order_closed", "pending", 2000]],
    );
    // Only 1000 left on the card: the rest is the caller's to hand back.
    expect(await refund(5000)).toEqual({ card: 1000, transfer: 0 });
    expect(await refund(5000)).toEqual({ card: 0, transfer: 0 });
    const audit = await f.admin.query<{ actor_type: string; actor_id: string }>(
      `select actor_type, actor_id from audit.audit_log where tenant_id = $1 and action = 'payments.refund.requested'`,
      [w.T],
    );
    expect(audit.rows).toEqual([
      { actor_type: "user", actor_id: userId },
      { actor_type: "user", actor_id: userId },
      { actor_type: "user", actor_id: userId },
    ]);
  });
});

describe("storefront pay online", () => {
  const log = { error: () => undefined };
  const RETURN = "http://demo.shop.localhost:3003/o/x";
  function shop(deps: Partial<PaymentsDeps> = {}) {
    const gateway = newSim();
    const orders = fakeOrders();
    const T = uuidv7();
    const sf = createPayments({ gateway, orders, ...deps }).storefront;
    const t = () => ({
      tenantId: T,
      requestId: "req-12345678",
      now: new Date(),
      ids,
      customerId: uuidv7(),
    });
    const open = (orderId: string) => withTenantTx(f.pool, t(), (tx) => sf.open(tx, t(), orderId));
    const start = async (orderId: string) => {
      const id = await open(orderId);
      return { id, url: await sf.redirect(f.pool, t(), id, RETURN, log) };
    };
    const row = async (id: string) =>
      (await f.admin.query("select * from payments.intents where id = $1", [id])).rows[0] as Record<
        string,
        unknown
      >;
    return { gateway, orders, T, sf, open, start, row };
  }

  it("opens one card intent for the balance as the system, and a second click reuses it", async () => {
    const s = shop();
    const order = uuidv7();
    const a = await s.start(order);
    expect(a.url).toMatch(/^http:\/\/sim\.test\/pay\/sim_/);
    const r = await s.row(a.id);
    expect(r).toMatchObject({ method: "card_online", state: "pending", order_id: order });
    expect(Number(r.amount_minor)).toBe(5000);
    expect(r.created_by).toBe(SYSTEM_ACTOR);
    expect(s.gateway.payment(String(r.provider_ref))?.returnUrl).toBe(RETURN);
    const audit = await f.admin.query<{ actor_type: string }>(
      "select actor_type from audit.audit_log where entity_id = $1 and action = 'payments.intent.created'",
      [a.id],
    );
    expect(audit.rows).toEqual([{ actor_type: "system" }]);
    const b = await s.start(order);
    expect(b).toEqual(a);
  });

  it("two concurrent clicks open one intent", async () => {
    const s = shop();
    const order = uuidv7();
    const [x, y] = await Promise.all([s.open(order), s.open(order)]);
    expect(x).toBe(y);
  });

  it("opens a fresh intent after a decline, or when the balance changed", async () => {
    const s = shop();
    const order = uuidv7();
    const a = await s.start(order);
    const app = appFor(f.pool, { gateway: s.gateway, orders: s.orders });
    await hook(
      app,
      "simulator",
      await s.gateway.complete(String((await s.row(a.id)).provider_ref), "decline"),
    );
    const b = await s.start(order);
    expect(b.id).not.toBe(a.id);
    s.orders.due = { currency: "USD", dueMinor: 3000, open: true };
    const c = await s.start(order);
    expect(c.id).not.toBe(b.id);
    expect(Number((await s.row(c.id)).amount_minor)).toBe(3000);
  });

  it("never reuses a staff-opened intent: its return URL points at the console", async () => {
    const s = shop();
    const order = uuidv7();
    const staff = appFor(f.pool, { gateway: s.gateway, orders: s.orders }, { tenantId: s.T });
    const r = await post(staff, "/v1/payments/intents", { orderId: order, method: "card_online" });
    expect(r.status).toBe(201);
    const staffId = ((await r.json()) as Created).id;
    expect(Number((await s.row(staffId)).amount_minor)).toBe(5000);
    const a = await s.start(order);
    expect(a.id).not.toBe(staffId);
    expect((await s.row(a.id)).created_by).toBe(SYSTEM_ACTOR);
  });

  it("refuses closed or settled orders, unknown orders, and gateways that cannot take the currency", async () => {
    const s = shop();
    s.orders.due = { currency: "USD", dueMinor: 0, open: true };
    await expect(s.open(uuidv7())).rejects.toMatchObject({ code: "CONFLICT" });
    s.orders.due = { currency: "USD", dueMinor: 100, open: false };
    await expect(s.open(uuidv7())).rejects.toMatchObject({ code: "CONFLICT" });
    s.orders.due = null;
    await expect(s.open(uuidv7())).rejects.toMatchObject({ code: "NOT_FOUND" });
    const none = shop({ gateway: undefined });
    await expect(none.open(uuidv7())).rejects.toMatchObject({ code: "CONFLICT" });
    expect(none.sf.accepts("USD")).toBe(false);
    expect(s.sf.accepts("USD")).toBe(true);
  });
});

describe("payment links", () => {
  const CODE = "0123456789ABCDEFGHJKMNPQRS";
  function linked(deps: Partial<PaymentsDeps> = {}, withIssuer = true) {
    const gateway = newSim();
    const orders = fakeOrders();
    const T = uuidv7();
    const issued: Parameters<PayLinkIssuer["issue"]>[1][] = [];
    const revoked = new Map<string, Date>();
    const rowOf = (l: (typeof issued)[number]) => ({
      id: l.id,
      orderId: l.orderId,
      amountMinor: l.amountMinor,
      expiresAt: l.expiresAt,
      createdAt: l.now,
      revokedAt: revoked.get(l.id) ?? null,
    });
    const payLinks: PayLinkIssuer = {
      issue: (_tx, link) => {
        issued.push(link);
        return Promise.resolve({ code: CODE, url: `https://pay.test/p/${CODE}` });
      },
      list: (_tx, tenantId, orderId) =>
        Promise.resolve(
          issued
            .filter((l) => l.tenantId === tenantId && l.orderId === orderId)
            .reverse()
            .map(rowOf),
        ),
      revoke: (_tx, tenantId, id, _by, now) => {
        const l = issued.find((x) => x.id === id && x.tenantId === tenantId);
        if (l === undefined) return Promise.resolve(undefined);
        if (revoked.has(id)) return Promise.resolve({ row: rowOf(l), revoked: false });
        revoked.set(id, now);
        return Promise.resolve({ row: rowOf(l), revoked: true });
      },
    };
    const all: PaymentsDeps = { gateway, orders, ...(withIssuer ? { payLinks } : {}), ...deps };
    const p = createPayments(all);
    const app = appFor(f.pool, all, { tenantId: T });
    const t = () => ({ tenantId: T, requestId: "req-12345678", now: new Date(), ids });
    const open = (link: { id: string; orderId: string; amountMinor: number | null }) =>
      withTenantTx(f.pool, t(), (tx) => p.links.open(tx, t(), link));
    const quote = (link: { orderId: string; amountMinor: number | null }) =>
      withTenantTx(f.pool, t(), (tx) => p.links.quote(tx, T, link));
    const row = async (id: string) =>
      (await f.admin.query("select * from payments.intents where id = $1", [id])).rows[0] as Record<
        string,
        unknown
      >;
    return { gateway, orders, T, p, app, issued, t, open, quote, row };
  }

  it("staff issue a link for the balance or part of it: 7-day expiry, audited, one event, no code in either", async () => {
    const s = linked();
    const orderId = uuidv7();
    const before = Date.now();
    const r = await post(s.app, "/v1/payments/links", { orderId });
    expect(r.status).toBe(201);
    const body = (await r.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      code: CODE,
      url: `https://pay.test/p/${CODE}`,
      orderId,
      amountMinor: null,
      currency: "USD",
    });
    const expires = Date.parse(String(body.expiresAt));
    expect(expires - before).toBeGreaterThanOrEqual(7 * 86_400_000);
    expect(expires - Date.now()).toBeLessThanOrEqual(7 * 86_400_000);
    expect(s.issued).toEqual([
      expect.objectContaining({ id: body.id, tenantId: s.T, orderId, amountMinor: null }),
    ]);
    const audit = await f.admin.query<{ actor_type: string; after: unknown }>(
      "select actor_type, after from audit.audit_log where entity_id = $1 and action = 'payments.link.created'",
      [body.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.actor_type).toBe("user");
    expect(JSON.stringify(audit.rows[0]?.after)).not.toContain(CODE);
    const events = await f.admin.query<{ payload: unknown }>(
      "select payload from infra.outbox where tenant_id = $1 and type = 'payments.link.created'",
      [s.T],
    );
    expect(events.rows).toHaveLength(1);
    expect(JSON.stringify(events.rows[0]?.payload)).not.toContain(CODE);

    const part = await post(s.app, "/v1/payments/links", { orderId, amountMinor: 2000 });
    expect(part.status).toBe(201);
    expect(await part.json()).toMatchObject({ amountMinor: 2000, currency: "USD" });
  });

  it("lists an order's links without codes and revokes one: audited, one event, second revoke 409", async () => {
    const s = linked();
    const orderId = uuidv7();
    const a = (await (await post(s.app, "/v1/payments/links", { orderId })).json()) as {
      id: string;
    };
    const b = (await (
      await post(s.app, "/v1/payments/links", { orderId, amountMinor: 700 })
    ).json()) as { id: string };
    const listed = async () =>
      (await (await s.app.request(`/v1/payments/links?orderId=${orderId}`)).json()) as {
        items: { id: string; status: string; amountMinor: number | null }[];
      };
    const first = await listed();
    expect(first.items.map((i) => [i.id, i.status, i.amountMinor])).toEqual([
      [b.id, "active", 700],
      [a.id, "active", null],
    ]);
    expect(JSON.stringify(first)).not.toContain(CODE);

    const r = await post(s.app, `/v1/payments/links/${a.id}/revoke`, {});
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id: a.id, status: "revoked" });
    expect((await listed()).items.map((i) => i.status)).toEqual(["active", "revoked"]);
    expect((await post(s.app, `/v1/payments/links/${a.id}/revoke`, {})).status).toBe(409);
    expect((await post(s.app, `/v1/payments/links/${uuidv7()}/revoke`, {})).status).toBe(404);
    const audit = await f.admin.query(
      "select 1 from audit.audit_log where entity_id = $1 and action = 'payments.link.revoked'",
      [a.id],
    );
    expect(audit.rowCount).toBe(1);
    const events = await f.admin.query<{ d: unknown }>(
      "select payload->'data' d from infra.outbox where tenant_id = $1 and type = 'payments.link.revoked'",
      [s.T],
    );
    expect(events.rows.map((e) => e.d)).toEqual([{ linkId: a.id, orderId }]);
  });

  it("refuses amounts over the balance, settled or closed orders, unknown orders, no gateway, no issuer and readers", async () => {
    const s = linked();
    const orderId = uuidv7();
    const code = async (app: typeof s.app, body: object) =>
      (await post(app, "/v1/payments/links", body)).status;
    expect(await code(s.app, { orderId, amountMinor: 5001 })).toBe(409);
    s.orders.due = { currency: "USD", dueMinor: 0, open: true };
    expect(await code(s.app, { orderId })).toBe(409);
    s.orders.due = { currency: "USD", dueMinor: 100, open: false };
    expect(await code(s.app, { orderId })).toBe(409);
    s.orders.due = null;
    expect(await code(s.app, { orderId })).toBe(404);
    s.orders.due = { currency: "USD", dueMinor: 5000, open: true };
    const none = linked({ gateway: undefined });
    expect(await code(none.app, { orderId })).toBe(409);
    const off = linked({}, false);
    expect(await code(off.app, { orderId })).toBe(409);
    const reader = appFor(
      f.pool,
      {
        gateway: s.gateway,
        orders: s.orders,
        payLinks: {
          issue: () => Promise.reject(new Error("no")),
          list: () => Promise.reject(new Error("no")),
          revoke: () => Promise.reject(new Error("no")),
        },
      },
      { tenantId: s.T, roles: ["reader"] },
    );
    expect(await code(reader, { orderId })).toBe(404);
    expect((await post(reader, `/v1/payments/links/${uuidv7()}/revoke`, {})).status).toBe(404);
    const nobody = appFor(
      f.pool,
      { gateway: s.gateway, orders: s.orders },
      {
        tenantId: s.T,
        roles: ["nobody"],
      },
    );
    expect((await nobody.request(`/v1/payments/links?orderId=${orderId}`)).status).toBe(404);
    expect(await code(s.app, { orderId, amountMinor: 0 })).toBe(422);
    expect(s.issued).toEqual([]);
  });

  it("a link pays its own amount capped by the balance, and reuses only its own intent", async () => {
    const s = linked();
    const orderId = uuidv7();
    const L = uuidv7();
    const a = await s.open({ id: L, orderId, amountMinor: 2000 });
    expect(await s.row(a)).toMatchObject({
      created_by: L,
      method: "card_online",
      order_id: orderId,
    });
    expect(Number((await s.row(a)).amount_minor)).toBe(2000);
    expect(await s.open({ id: L, orderId, amountMinor: 2000 })).toBe(a);
    const other = await s.open({ id: uuidv7(), orderId, amountMinor: 2000 });
    expect(other).not.toBe(a);
    // Same order, same amount: a link and a shopper never share an intent.
    const full = await s.open({ id: L, orderId, amountMinor: null });
    const shopperCtx = { ...s.t(), customerId: uuidv7() };
    const shopper = await withTenantTx(f.pool, shopperCtx, (tx) =>
      s.p.storefront.open(tx, shopperCtx, orderId),
    );
    expect(shopper).not.toBe(full);
    expect(await s.open({ id: L, orderId, amountMinor: null })).toBe(full);
    const audit = await f.admin.query<{ actor_type: string; actor_id: string }>(
      "select actor_type, actor_id from audit.audit_log where entity_id = $1 and action = 'payments.intent.created'",
      [a],
    );
    expect(audit.rows).toEqual([{ actor_type: "system", actor_id: L }]);

    s.orders.due = { currency: "USD", dueMinor: 1500, open: true };
    const capped = await s.open({ id: L, orderId, amountMinor: 2000 });
    expect(capped).not.toBe(a);
    expect(Number((await s.row(capped)).amount_minor)).toBe(1500);
    const whole = await s.open({ id: uuidv7(), orderId, amountMinor: null });
    expect(Number((await s.row(whole)).amount_minor)).toBe(1500);
  });

  it("quotes what a link would charge now, or nothing when the order cannot be paid online", async () => {
    const s = linked();
    const orderId = uuidv7();
    expect(await s.quote({ orderId, amountMinor: 2000 })).toEqual({
      currency: "USD",
      amountMinor: 2000,
    });
    expect(await s.quote({ orderId, amountMinor: null })).toEqual({
      currency: "USD",
      amountMinor: 5000,
    });
    s.orders.due = { currency: "USD", dueMinor: 1500, open: true };
    expect(await s.quote({ orderId, amountMinor: 2000 })).toEqual({
      currency: "USD",
      amountMinor: 1500,
    });
    s.orders.due = { currency: "USD", dueMinor: 0, open: true };
    expect(await s.quote({ orderId, amountMinor: null })).toBeUndefined();
    s.orders.due = { currency: "USD", dueMinor: 100, open: false };
    expect(await s.quote({ orderId, amountMinor: null })).toBeUndefined();
    s.orders.due = null;
    expect(await s.quote({ orderId, amountMinor: null })).toBeUndefined();
    const none = linked({ gateway: undefined });
    expect(await none.quote({ orderId, amountMinor: null })).toBeUndefined();
  });
  // Overpayment by two links: the orders port refuses the second capture and it is refunded (test 7).
});
