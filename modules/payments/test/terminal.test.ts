import { withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { claimSaleTender, refundSaleCaptures } from "../src/application/terminal.ts";
import { runUnclaimed } from "../src/index.ts";

import { appFor, fakeOrders, hook, ids, newSim, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";

let f: Fixture;
beforeAll(async () => {
  f = await setup();
});
afterAll(async () => {
  await f.drop();
});

interface View {
  id: string;
  state: string;
  qrPayload: string | null;
}

function world() {
  const gateway = newSim();
  const T = uuidv7();
  const D = uuidv7();
  const deps = { gateway, orders: fakeOrders() };
  const app = appFor(f.pool, deps, { device: { deviceId: D, tenantId: T } });
  const other = appFor(f.pool, deps, { device: { deviceId: uuidv7(), tenantId: T } });
  const open = (a = app, body: object = { id: uuidv7(), amountMinor: 1500, currency: "USD" }) =>
    a.request("/v1/payments/terminal/intents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const row = async (id: string) =>
    (await f.admin.query("select * from payments.intents where id = $1", [id])).rows[0] as Record<
      string,
      unknown
    >;
  const capture = async (id: string) =>
    hook(app, "simulator", await gateway.complete(String((await row(id)).provider_ref), "approve"));
  const t = { tenantId: T, terminalId: D, requestId: "req-12345678", now: new Date(), ids };
  const inTx = <R>(fn: (tx: Parameters<Parameters<typeof withTenantTx>[2]>[0]) => Promise<R>) =>
    withTenantTx(f.pool, { tenantId: T, requestId: "req-12345678" }, fn);
  return { gateway, T, D, app, other, open, row, capture, t, inTx };
}

describe("terminal QR tender", () => {
  it("opens a QR under the terminal's id; a retry replays; another amount is 409", async () => {
    const w = world();
    const id = uuidv7();
    const r = await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    expect(r.status).toBe(201);
    const v = (await r.json()) as View;
    expect(v).toMatchObject({ id, state: "pending" });
    expect(v.qrPayload).toContain("WBSIM:");
    expect(await w.row(id)).toMatchObject({ terminal_id: w.D, method: "qr", order_id: null });

    const again = await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as View).id).toBe(id);
    expect((await w.open(w.app, { id, amountMinor: 1600, currency: "USD" })).status).toBe(409);
  });

  it("another terminal cannot open, read or cancel it (404); a user session is 401", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    expect((await w.open(w.other, { id, amountMinor: 1500, currency: "USD" })).status).toBe(404);
    expect((await w.other.request(`/v1/payments/terminal/intents/${id}`)).status).toBe(404);
    expect(
      (await w.other.request(`/v1/payments/terminal/intents/${id}/cancel`, { method: "POST" }))
        .status,
    ).toBe(404);
    const user = appFor(f.pool, { gateway: w.gateway, orders: fakeOrders() }, { tenantId: w.T });
    expect((await user.request(`/v1/payments/terminal/intents/${id}`)).status).toBe(401);
  });

  it("rejects a non-v7 id", async () => {
    const w = world();
    const r = await w.open(w.app, {
      id: "01900000-0000-4000-8000-000000000001",
      amountMinor: 1,
      currency: "USD",
    });
    expect(r.status).toBe(422);
  });

  it("polls to succeeded; cancel after capture answers succeeded, not 409", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    expect((await w.capture(id)).status).toBe(200);
    const poll = await w.app.request(`/v1/payments/terminal/intents/${id}`);
    expect(((await poll.json()) as View).state).toBe("succeeded");
    const c = await w.app.request(`/v1/payments/terminal/intents/${id}/cancel`, { method: "POST" });
    expect(c.status).toBe(200);
    expect(((await c.json()) as View).state).toBe("succeeded");
  });

  it("cancel closes an open QR at the gateway too", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    const ref = String((await w.row(id)).provider_ref);
    const c = await w.app.request(`/v1/payments/terminal/intents/${id}/cancel`, { method: "POST" });
    expect(((await c.json()) as View).state).toBe("canceled");
    expect(w.gateway.payment(ref)?.state).toBe("canceled");
  });

  it("a sale claims a capture once, for exactly its amount; void refunds it", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    const saleId = uuidv7();
    const claim = (o: Partial<{ saleId: string; amountMinor: number; currency: string }> = {}) =>
      w.inTx((tx) =>
        claimSaleTender(tx, w.t, {
          intentId: id,
          saleId,
          amountMinor: 1500,
          currency: "USD",
          ...o,
        }),
      );
    expect(await claim()).toBe(false); // not captured yet
    await w.capture(id);
    expect(await claim({ amountMinor: 1400 })).toBe(false);
    expect(await claim({ currency: "EUR" })).toBe(false);
    expect(await claim()).toBe(true);
    expect(await claim()).toBe(true); // same sale: idempotent
    expect(await claim({ saleId: uuidv7() })).toBe(false);
    const claimedEvents = await f.admin.query<{ d: unknown }>(
      "select payload->'data' d from infra.outbox where tenant_id = $1 and type = 'payments.intent.claimed'",
      [w.T],
    );
    expect(claimedEvents.rows.map((r) => r.d)).toEqual([
      { intentId: id, saleId, amountMinor: 1500, currency: "USD" },
    ]); // once: the replayed claim writes nothing
    expect(
      await w.inTx((tx) =>
        claimSaleTender(
          tx,
          { ...w.t, terminalId: uuidv7() },
          {
            intentId: id,
            saleId,
            amountMinor: 1500,
            currency: "USD",
          },
        ),
      ),
    ).toBe(false);

    const queued = await w.inTx((tx) =>
      refundSaleCaptures(tx, w.t, { saleId, currency: "USD", reason: "sale_voided" }),
    );
    expect(queued).toBe(1500);
    const refunds = (
      await f.admin.query(
        "select reason, amount_minor from payments.refunds where intent_id = $1",
        [id],
      )
    ).rows;
    expect(refunds).toEqual([{ reason: "sale_voided", amount_minor: "1500" }]);
    // Nothing left to refund.
    expect(
      await w.inTx((tx) =>
        refundSaleCaptures(tx, w.t, { saleId, currency: "USD", reason: "sale_returned" }),
      ),
    ).toBe(0);
  });

  it("a partial return refunds only its amount; a claimed intent refuses a manual refund", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    await w.capture(id);
    const saleId = uuidv7();
    await w.inTx((tx) =>
      claimSaleTender(tx, w.t, { intentId: id, saleId, amountMinor: 1500, currency: "USD" }),
    );
    const queued = await w.inTx((tx) =>
      refundSaleCaptures(tx, w.t, {
        saleId,
        currency: "USD",
        reason: "sale_returned",
        intentId: id,
        amountMinor: 500,
      }),
    );
    expect(queued).toBe(500);
    expect(Number((await w.row(id)).refunded_minor)).toBe(500);

    const staff = appFor(f.pool, { gateway: w.gateway, orders: fakeOrders() }, { tenantId: w.T });
    const r = await staff.request(`/v1/payments/intents/${id}/refunds`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}` },
      body: JSON.stringify({ amountMinor: 100, reason: "manual" }),
    });
    expect(r.status).toBe(409);
  });
});

describe("unclaimed captures", () => {
  it("a capture no sale claimed in 72 h opens one issue, once; claimed and recent ones stay quiet", async () => {
    const w = world();
    const capturedQr = async () => {
      const id = uuidv7();
      expect((await w.open(w.app, { id, amountMinor: 1500, currency: "USD" })).status).toBe(201);
      expect((await w.capture(id)).status).toBe(200);
      return id;
    };
    const [stale, claimed] = [await capturedQr(), await capturedQr()];
    await capturedQr(); // recent: inside the window, not yet unclaimed
    await w.inTx((tx) =>
      claimSaleTender(tx, w.t, {
        intentId: claimed,
        saleId: uuidv7(),
        amountMinor: 1500,
        currency: "USD",
      }),
    );
    await f.admin.query(
      "update payments.intents set captured_at = now() - interval '73 hours' where id = any($1::uuid[])",
      [[stale, claimed]],
    );
    const errors: object[] = [];
    const jobs = {
      pool: f.worker,
      gateway: w.gateway,
      ids,
      now: () => new Date(),
      logger: { error: (o: object) => errors.push(o) },
    };

    expect(await runUnclaimed(jobs)).toBe(1);
    expect(await runUnclaimed(jobs)).toBe(0);

    const issues = await f.admin.query(
      `select kind, subject_id, intent_id, expected_minor::int as expected, currency, status
         from payments.recon_issues where tenant_id = $1`,
      [w.T],
    );
    expect(issues.rows).toEqual([
      {
        kind: "unclaimed_capture",
        subject_id: stale,
        intent_id: stale,
        expected: 1500,
        currency: "USD",
        status: "open",
      },
    ]);
    const events = await f.admin.query<{ d: unknown }>(
      "select payload->'data' d from infra.outbox where tenant_id = $1 and type = 'payments.recon_issue.opened'",
      [w.T],
    );
    expect(events.rows.map((r) => r.d)).toEqual([
      expect.objectContaining({ kind: "unclaimed_capture", intentId: stale }),
    ]);
    expect((await w.row(stale)).state).toBe("succeeded");
    const refunds = await f.admin.query("select 1 from payments.refunds where intent_id = $1", [
      stale,
    ]);
    expect(refunds.rowCount).toBe(0); // never auto-refunded: the shopper may have the goods
    expect(errors).toEqual([]);

    // The terminal syncs late: its sale claims the capture and closes the issue.
    expect(
      await w.inTx((tx) =>
        claimSaleTender(tx, w.t, {
          intentId: stale,
          saleId: uuidv7(),
          amountMinor: 1500,
          currency: "USD",
        }),
      ),
    ).toBe(true);
    const after = await f.admin.query(
      "select status from payments.recon_issues where tenant_id = $1 and subject_id = $2",
      [w.T, stale],
    );
    expect(after.rows).toEqual([{ status: "resolved" }]);
    const resolved = await f.admin.query<{ d: unknown }>(
      "select payload->'data' d from infra.outbox where tenant_id = $1 and type = 'payments.recon_issue.resolved'",
      [w.T],
    );
    expect(resolved.rows.map((r) => r.d)).toEqual([
      expect.objectContaining({ kind: "unclaimed_capture", intentId: stale }),
    ]);
  });

  it("a claim racing the job wins: the job waits on the intent and opens nothing", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    await w.capture(id);
    await f.admin.query(
      "update payments.intents set captured_at = now() - interval '73 hours' where id = $1",
      [id],
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let claimed!: () => void;
    const locked = new Promise<void>((r) => {
      claimed = r;
    });
    // The sale's tx claims the intent and stays open while the job runs.
    const claim = w.inTx(async (tx) => {
      const ok = await claimSaleTender(tx, w.t, {
        intentId: id,
        saleId: uuidv7(),
        amountMinor: 1500,
        currency: "USD",
      });
      claimed();
      await gate;
      return ok;
    });
    // Start the job only once the claim holds the row, or the job can win the race outright.
    await Promise.race([locked, claim]);
    const jobs = { pool: f.worker, gateway: w.gateway, ids, now: () => new Date() };
    const job$ = { done: false };
    const job = runUnclaimed(jobs).finally(() => (job$.done = true));
    // Wait until the job blocks on the claimed row (without the lock it would finish and open an issue).
    // A row-lock waiter shows as an ungranted transactionid lock; its tuple lock is granted.
    const waited = { seen: false };
    for (let i = 0; i < 200 && !job$.done && !waited.seen; i++) {
      const waiting = await f.admin.query(
        "select 1 from pg_locks where not granted and locktype = 'transactionid'",
      );
      waited.seen = waiting.rowCount !== 0;
      if (!waited.seen) await new Promise((r) => setTimeout(r, 50));
    }
    release();
    expect(waited.seen).toBe(true);
    expect(await claim).toBe(true);
    expect(await job).toBe(0);
    const issues = await f.admin.query("select 1 from payments.recon_issues where tenant_id = $1", [
      w.T,
    ]);
    expect(issues.rowCount).toBe(0);
  });

  it("catches up a capture missed while the worker was down for ten days", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 900, currency: "USD" });
    await w.capture(id);
    await f.admin.query(
      "update payments.intents set captured_at = now() - interval '10 days' where id = $1",
      [id],
    );
    const jobs = { pool: f.worker, gateway: w.gateway, ids, now: () => new Date() };
    expect(await runUnclaimed(jobs)).toBeGreaterThanOrEqual(1);
    const issues = await f.admin.query(
      "select 1 from payments.recon_issues where tenant_id = $1 and kind = 'unclaimed_capture' and subject_id = $2",
      [w.T, id],
    );
    expect(issues.rowCount).toBe(1);
  });

  it("discovery: worker only, window capped at 30 days, partial index", async () => {
    const T = uuidv7();
    await f.admin.query(
      `insert into payments.intents (tenant_id, id, amount_minor, currency, method, provider, state, expires_at, created_by,
         created_at, updated_at, provider_ref, captured_minor, captured_at, terminal_id, sale_id)
       select $1, gen_random_uuid(), 100, 'USD', 'qr', 'simulator', 'succeeded', now(), $1, now(), now(), 'unc_' || g,
              100, now() - interval '73 hours', gen_random_uuid(),
              case when g % 100 = 0 then null else gen_random_uuid() end
         from generate_series(1, 5000) g`,
      [T],
    );
    await f.admin.query("analyze payments.intents");
    const due = (fromH: number, toH: number) =>
      f.worker.query<{ t: string }>(
        "select t from payments.tenants_with_unclaimed(now() - make_interval(hours => $1), now() - make_interval(hours => $2)) t",
        [fromH, toH],
      );
    expect((await due(120, 72)).rows.map((r) => r.t)).toContain(T);
    expect((await due(72 + 30 * 24, 72)).rows.map((r) => r.t)).toContain(T); // 30-day catch-up
    expect((await due(72 + 30 * 24 + 1, 72)).rows).toEqual([]); // over 30 days: nothing
    expect((await due(72, 72)).rows).toEqual([]);
    await expect(
      f.pool.query("select payments.tenants_with_unclaimed(now() - interval '1 day', now())"),
    ).rejects.toThrow(/permission denied/);
    const c = await f.admin.connect();
    try {
      await c.query("set random_page_cost = 1.1");
      const plan = await c.query(
        `explain (format json) select distinct tenant_id from payments.intents
          where state = 'succeeded' and terminal_id is not null and sale_id is null
            and captured_at >= now() - interval '120 hours' and captured_at < now() - interval '72 hours'`,
      );
      expect(JSON.stringify(plan.rows[0])).toContain("intents_unclaimed_idx");
    } finally {
      c.release();
    }
  });
});
