import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runRefunds, runSettlement } from "../src/index.ts";

import { appFor, fakeOrders, hook, newSim, post, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";
import type { GatewayAdapter, SettlementLine } from "@wise-biz/payments-adapters/gateway";
import type { Simulator } from "@wise-biz/payments-adapters/simulator";

let f: Fixture;
beforeAll(async () => {
  f = await setup();
});
afterAll(async () => {
  await f.drop();
});

const today = () => new Date().toISOString().slice(0, 10);
const NEW_INTENT = { amountMinor: 2500, currency: "USD", method: "card_online" } as const;

function world(gateway: Simulator = newSim(), T = uuidv7()) {
  const orders = fakeOrders();
  const app = appFor(f.pool, { gateway, orders }, { tenantId: T });
  const errors: Record<string, unknown>[] = [];
  const jobs = (gw: GatewayAdapter = gateway) => ({
    pool: f.worker,
    gateway: gw,
    ids: { uuidv7 },
    now: () => new Date(),
    logger: { error: (o: object) => errors.push(o as Record<string, unknown>) },
  });
  /** Gateway whose settlement report is altered, like a real report that drops or garbles lines. */
  const tampered = (fn: (l: readonly SettlementLine[]) => SettlementLine[]): GatewayAdapter => ({
    ...gateway,
    settlements: async (a, b) => fn(await gateway.settlements(a, b)),
  });
  const create = async (body: object = NEW_INTENT) => {
    const r = await post(app, "/v1/payments/intents", body);
    expect(r.status).toBe(201);
    return ((await r.json()) as { id: string }).id;
  };
  const refOf = async (id: string) =>
    String(
      (
        await f.admin.query<{ provider_ref: string }>(
          "select provider_ref from payments.intents where id = $1",
          [id],
        )
      ).rows[0]?.provider_ref,
    );
  const pay = async (id: string) => {
    const res = await hook(app, "simulator", await gateway.complete(await refOf(id), "approve"));
    expect(res.status).toBe(200);
  };
  const refundRows = async (id: string) =>
    (await f.admin.query("select * from payments.refunds where intent_id = $1 order by id", [id]))
      .rows as { id: string; state: string; refund_ref: string | null; settled_at: Date | null }[];
  const intent = async (id: string) =>
    (await f.admin.query("select * from payments.intents where id = $1", [id])).rows[0] as Record<
      string,
      unknown
    >;
  const issues = async () =>
    (
      await f.admin.query(
        "select kind, status, note, expected_minor::int as expected, settled_minor::int as settled, subject_id from payments.recon_issues where tenant_id = $1 order by kind, id",
        [T],
      )
    ).rows as {
      kind: string;
      status: string;
      note: string | null;
      expected: number | null;
      settled: number | null;
      subject_id: string;
    }[];
  const count = async (sql: string) =>
    Number((await f.admin.query<{ n: string }>(sql, [T])).rows[0]?.n);
  const lineCount = () =>
    count("select count(*) n from payments.settlement_lines where tenant_id = $1");
  const eventCount = () =>
    count(
      "select count(*) n from infra.outbox where tenant_id = $1 and type = 'payments.settlement.reconciled'",
    );
  return {
    gateway,
    orders,
    T,
    app,
    errors,
    jobs,
    tampered,
    create,
    refOf,
    pay,
    refundRows,
    intent,
    issues,
    lineCount,
    eventCount,
  };
}

const manualRefund = (w: ReturnType<typeof world>, id: string, amountMinor: number) =>
  post(w.app, `/v1/payments/intents/${id}/refunds`, { amountMinor, reason: "manual" });

describe("settlement reconciliation", () => {
  it("a mixed day matches 100%: zero issues, pending refund finished with its ref, re-run is a no-op", async () => {
    const w = world();
    // Exhausted refund first: the gateway performs it, then the answer is lost, ten times.
    const lost = await w.create();
    await w.pay(lost);
    await manualRefund(w, lost, 100);
    const boom = {
      ...w.gateway,
      refund: async (i: Parameters<Simulator["refund"]>[0]) => {
        await w.gateway.refund(i);
        throw new Error("lost answer");
      },
    };
    for (let i = 0; i < 11; i++) await runRefunds({ ...w.jobs(), gateway: boom });
    expect((await w.refundRows(lost))[0]?.state).toBe("pending");
    expect((await w.issues()).map((q) => [q.kind, q.status])).toEqual([["refund_stuck", "open"]]);

    const plain = await w.create();
    await w.pay(plain);
    // Late capture after a cancel.
    const late = await w.create();
    await post(w.app, `/v1/payments/intents/${late}/cancel`, {});
    await hook(w.app, "simulator", await w.gateway.complete(await w.refOf(late), "approve"));
    // Amount mismatch.
    const mis = await w.create();
    await f.admin.query("update payments.intents set amount_minor = 9999 where id = $1", [mis]);
    await w.pay(mis);
    // Partial manual refund.
    const part = await w.create();
    await w.pay(part);
    expect((await manualRefund(w, part, 1000)).status).toBe(201);
    // Order closed.
    w.orders.accept = false;
    const closed = await w.create({ orderId: uuidv7(), method: "qr" });
    await w.pay(closed);
    await runRefunds(w.jobs());

    const day = today();
    const changed = await runSettlement(w.jobs(), { day });
    expect(changed).toBeGreaterThanOrEqual(1);
    // Settlement finished the stuck refund, which closes its issue; nothing else is open.
    const stuck = (await w.issues()).map((q) => [q.kind, q.status, q.note]);
    expect(stuck).toEqual([["refund_stuck", "resolved", "refund succeeded"]]);
    expect(await w.lineCount()).toBe(w.gateway.ledger().length);
    expect(w.gateway.ledger()).toHaveLength(11);
    const fin = (await w.refundRows(lost))[0];
    expect(fin?.state).toBe("succeeded");
    expect(fin?.refund_ref).toMatch(/^simr_/);
    expect(fin?.settled_at).not.toBeNull();
    for (const id of [lost, plain, late, mis, part, closed]) {
      const row = await w.intent(id);
      expect(row.settled_minor).toBe(row.captured_minor);
      expect(row.captured_at).not.toBeNull();
      for (const r of await w.refundRows(id)) expect(r.settled_at).not.toBeNull();
    }
    expect(await w.eventCount()).toBe(1);
    const ev = (
      await f.admin.query<{ d: unknown }>(
        "select payload->'data' d from infra.outbox where tenant_id = $1 and type = 'payments.settlement.reconciled'",
        [w.T],
      )
    ).rows[0]?.d as Record<string, unknown>;
    expect(ev).toMatchObject({
      day,
      provider: "simulator",
      lines: 11,
      matched: 11,
      issuesOpened: 0,
    });

    // Re-run: no new lines, issues or events.
    const audits = await f.admin.query<{ n: number }>(
      "select count(*)::int n from audit.audit_log where tenant_id = $1 and action = 'payments.settlement.reconciled'",
      [w.T],
    );
    await runSettlement(w.jobs(), { day });
    expect(await w.lineCount()).toBe(11);
    expect((await w.issues()).map((q) => [q.kind, q.status, q.note])).toEqual(stuck);
    expect(await w.eventCount()).toBe(1);
    expect(
      (
        await f.admin.query<{ n: number }>(
          "select count(*)::int n from audit.audit_log where tenant_id = $1 and action = 'payments.settlement.reconciled'",
          [w.T],
        )
      ).rows[0]?.n,
    ).toBe(audits.rows[0]?.n);
  });

  it("success never webhooked: one unexpected_capture", async () => {
    const w = world();
    const id = await w.create();
    await w.gateway.complete(await w.refOf(id), "approve");
    await runSettlement(w.jobs(), { day: today() });
    await runSettlement(w.jobs(), { day: today() });
    const is = await w.issues();
    expect(is).toHaveLength(1);
    expect(is[0]).toMatchObject({ kind: "unexpected_capture", expected: 0, settled: 2500 });
  });

  it("dropped capture line: missing_capture, then auto-resolved when a later run sees the line", async () => {
    const w = world();
    const id = await w.create();
    await w.pay(id);
    const drop = w.tampered(() => []);
    await runSettlement(w.jobs(drop), { day: today() });
    await runSettlement(w.jobs(drop), { day: today() });
    expect(await w.issues()).toMatchObject([
      { kind: "missing_capture", status: "open", expected: 2500 },
    ]);
    await runSettlement(w.jobs(), { day: today() });
    expect(await w.issues()).toMatchObject([
      { kind: "missing_capture", status: "resolved", note: "settled later" },
    ]);
    expect((await w.intent(id)).settled_minor).toBe("2500");
  });

  it("altered amount or currency: one amount_mismatch each; issue routes list, resolve, 409, tenant 404", async () => {
    const w = world();
    const a = await w.create();
    const b = await w.create();
    await w.pay(a);
    await w.pay(b);
    const refB = await w.refOf(b);
    await runSettlement(
      w.jobs(
        w.tampered((ls) =>
          ls.map((l) =>
            l.providerRef === refB
              ? { ...l, currency: "EUR" }
              : { ...l, amountMinor: l.amountMinor - 1 },
          ),
        ),
      ),
      { day: today() },
    );
    const is = await w.issues();
    expect(is.map((i) => i.kind)).toEqual(["amount_mismatch", "amount_mismatch"]);
    expect(is.find((i) => i.settled === 2499)).toMatchObject({ expected: 2500 });

    const p1 = (await (
      await w.app.request("/v1/payments/reconciliation/issues?limit=1")
    ).json()) as {
      items: { id: string; status: string; version: number }[];
      nextCursor: string;
    };
    expect(p1.items).toHaveLength(1);
    const p2 = (await (
      await w.app.request(`/v1/payments/reconciliation/issues?limit=1&after=${p1.nextCursor}`)
    ).json()) as { items: unknown[]; nextCursor: null };
    expect(p2.items).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();
    const id = p1.items[0]?.id ?? "";
    const url = `/v1/payments/reconciliation/issues/${id}/resolve`;

    const other = appFor(f.pool, { gateway: w.gateway, orders: w.orders }, { tenantId: uuidv7() });
    expect((await post(other, url, { note: "x" })).status).toBe(404);
    const reader = appFor(
      f.pool,
      { gateway: w.gateway, orders: w.orders },
      { tenantId: w.T, roles: ["reader"] },
    );
    expect((await post(reader, url, { note: "x" })).status).toBe(404);
    expect((await reader.request("/v1/payments/reconciliation/issues?status=open")).status).toBe(
      200,
    );
    expect((await post(w.app, url, { note: "x", version: 99 })).status).toBe(409);
    expect((await post(w.app, url, { note: "" })).status).toBe(422);
    const ok = await post(w.app, url, { note: "checked with gateway" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      status: "resolved",
      note: "checked with gateway",
      version: 2,
    });
    expect((await post(w.app, url, { note: "again" })).status).toBe(409);
    expect(
      (
        await f.admin.query<{ d: { issueId: string; kind: string } }>(
          "select payload->'data' d from infra.outbox where tenant_id = $1 and type = 'payments.recon_issue.resolved'",
          [w.T],
        )
      ).rows.map((r) => r.d),
    ).toMatchObject([{ issueId: id, kind: "amount_mismatch" }]);
    expect(
      (
        await f.admin.query<{ resolved_by: string | null }>(
          "select resolved_by from payments.recon_issues where id = $1",
          [id],
        )
      ).rows[0]?.resolved_by,
    ).not.toBeNull();
    const open = (await (
      await w.app.request("/v1/payments/reconciliation/issues?status=open")
    ).json()) as {
      items: unknown[];
    };
    expect(open.items).toHaveLength(1);

    const rep = (await (
      await w.app.request(`/v1/payments/reconciliation/days/${today()}`)
    ).json()) as {
      lastImportedAt: string | null;
      currencies: { currency: string; captured: object; settled: object; issuesOpen: number }[];
    };
    expect(rep.lastImportedAt).not.toBeNull();
    expect(rep.currencies).toEqual([
      {
        currency: "USD",
        captured: { count: 2, minor: 5000 },
        settled: { count: 2, minor: 4999 + 2500 - 2500 + 0 },
        refundsSettledMinor: 0,
        issuesOpen: 1,
      },
    ]);
    expect((await w.app.request("/v1/payments/reconciliation/days/2026-13-45")).status).toBe(422);
    expect((await w.app.request("/v1/payments/reconciliation/days/nope")).status).toBe(422);
    const empty = (await (
      await w.app.request("/v1/payments/reconciliation/days/2020-01-01")
    ).json()) as {
      currencies: unknown[];
      lastImportedAt: null;
    };
    expect(empty).toMatchObject({ currencies: [], lastImportedAt: null });
  });

  it("refund lines: foreign refund, failed row, amount drift, match by refund_ref, dropped line", async () => {
    const w = world();
    // unexpected_refund: the gateway refunded something we never asked for.
    const a = await w.create();
    await w.pay(a);
    await w.gateway.refund({
      providerRef: await w.refOf(a),
      amountMinor: 100,
      currency: "USD",
      idempotencyKey: "foreign",
    });
    // refund_state_mismatch: our row says failed, the gateway refunded.
    const b = await w.create();
    await w.pay(b);
    await manualRefund(w, b, 200);
    await runRefunds(w.jobs());
    await f.admin.query("update payments.refunds set state = 'failed' where intent_id = $1", [b]);
    // amount_mismatch: our row drifted from the gateway.
    const c = await w.create();
    await w.pay(c);
    await manualRefund(w, c, 300);
    await runRefunds(w.jobs());
    await f.admin.query("update payments.refunds set amount_minor = 301 where intent_id = $1", [c]);
    // Matched by refund_ref when the reference is unknown.
    const d = await w.create();
    await w.pay(d);
    await manualRefund(w, d, 400);
    await runRefunds(w.jobs());
    const refD = await w.refOf(d);
    const noRef = w.tampered((ls) =>
      ls.map((l) =>
        l.kind === "refund" && l.providerRef === refD ? { ...l, reference: "zzz" } : l,
      ),
    );
    await runSettlement(w.jobs(noRef), { day: today() });
    const kinds = (await w.issues()).map((i) => i.kind);
    expect(kinds).toEqual(["amount_mismatch", "refund_state_mismatch", "unexpected_refund"]);
    expect((await w.refundRows(d))[0]?.settled_at).not.toBeNull();

    // A succeeded refund missing from the report opens missing_refund; the next full report resolves it.
    const e = await w.create();
    await w.pay(e);
    await manualRefund(w, e, 500);
    await runRefunds(w.jobs());
    const refE = await w.refOf(e);
    await runSettlement(
      w.jobs(
        w.tampered((ls) => ls.filter((l) => !(l.kind === "refund" && l.providerRef === refE))),
      ),
      { day: today() },
    );
    expect((await w.issues()).filter((i) => i.kind === "missing_refund")).toMatchObject([
      { status: "open", expected: 500 },
    ]);
    await runSettlement(w.jobs(), { day: today() });
    expect((await w.issues()).filter((i) => i.kind === "missing_refund")).toMatchObject([
      { status: "resolved", note: "settled later" },
    ]);
  });

  it("two tenants share one gateway account: lines stay in their tenant; orphans are counted, not stored", async () => {
    const sim = newSim();
    const A = world(sim);
    const B = world(sim);
    const ia = await A.create();
    const ib = await B.create();
    await A.pay(ia);
    await B.pay(ib);
    const orphan = await sim.createIntent({
      intentId: uuidv7(),
      amountMinor: 77,
      currency: "USD",
      method: "qr",
      expiresAt: new Date(),
      idempotencyKey: "orphan",
    });
    await sim.complete(orphan.providerRef, "approve");
    await runSettlement(A.jobs(), { day: today() });
    for (const [w, id, other] of [
      [A, ia, ib],
      [B, ib, ia],
    ] as const) {
      const rows = (
        await f.admin.query<{ intent_id: string }>(
          "select intent_id from payments.settlement_lines where tenant_id = $1",
          [w.T],
        )
      ).rows;
      expect(rows.map((r) => r.intent_id)).toEqual([id]);
      expect(rows.some((r) => r.intent_id === other)).toBe(false);
      expect(await w.issues()).toEqual([]);
    }
    expect(
      (
        await f.admin.query<{ n: number }>(
          "select count(*)::int n from payments.settlement_lines where provider_ref = $1",
          [orphan.providerRef],
        )
      ).rows[0]?.n,
    ).toBe(0);
    const log = A.errors.filter((e) => e.orphan_lines !== undefined);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ job: "payments-settlement", orphan_lines: 1 });
    expect(JSON.stringify(log)).not.toContain(orphan.providerRef);
  });

  it("no settlements on the gateway: no-op; bad day rejected; default day is yesterday", async () => {
    const w = world();
    const bare: GatewayAdapter = {
      provider: w.gateway.provider,
      capabilities: w.gateway.capabilities,
      createIntent: w.gateway.createIntent,
      cancel: w.gateway.cancel,
      refund: w.gateway.refund,
      parseWebhook: w.gateway.parseWebhook,
    };
    expect(await runSettlement(w.jobs(bare))).toBe(0);
    await expect(runSettlement(w.jobs(), { day: "2026-99-99" })).rejects.toThrow(RangeError);
    await expect(runSettlement(w.jobs(), { day: "x" })).rejects.toThrow(RangeError);
    expect(await runSettlement(w.jobs())).toBeGreaterThanOrEqual(0);
  });

  it("a failing tenant is logged and skipped", async () => {
    const w = world();
    const id = await w.create();
    await w.pay(id);
    // Passes line validation but is outside Postgres's timestamp range, so the tenant tx fails.
    const bad = w.tampered((ls) =>
      ls.map((l) => ({ ...l, settledAt: new Date("-010000-01-01T00:00:00Z") })),
    );
    await runSettlement(w.jobs(bad), { day: today() });
    expect(w.errors.some((e) => e.tenant_id === w.T && typeof e.error === "string")).toBe(true);
    expect(await w.lineCount()).toBe(0);
  });

  it("malformed report lines are dropped and counted; the valid lines still settle", async () => {
    const w = world();
    const id = await w.create();
    await w.pay(id);
    const junk = w.tampered((ls) => [
      ...ls,
      ...ls.map((l) => ({ ...l, lineId: `${l.lineId}-zero`, amountMinor: 0 })),
      ...ls.map((l) => ({ ...l, lineId: `${l.lineId}-lc`, currency: "usd" })),
      ...ls.map((l) => ({ ...l, lineId: "", settledAt: new Date(Number.NaN) })),
    ]);
    await runSettlement(w.jobs(junk), { day: today() });
    const log = w.errors.filter((e) => e.invalid_lines !== undefined);
    expect(log).toEqual([{ job: "payments-settlement", day: today(), invalid_lines: 3 }]);
    expect(await w.lineCount()).toBe(1);
    expect(await w.issues()).toEqual([]);
    expect(Number((await w.intent(id)).settled_minor)).toBe(2500);
  });
});

// Mirror of the two halves of payments.tenants_to_settle (0002), for EXPLAIN.
const INTENT_SCAN =
  "select i.tenant_id from payments.intents i where i.captured_at >= $1 and i.captured_at < $2 and i.settled_minor = 0 and i.provider = $3";
const REFUND_SCAN =
  "select r.tenant_id from payments.refunds r where r.state = 'succeeded' and r.settled_at is null and r.updated_at >= $1 and r.updated_at < $2";

describe("settlement database", () => {
  it("tenants_for_refs: worker only, bounded, set-based", async () => {
    const w = world();
    const id = await w.create();
    const ref = await w.refOf(id);
    const q = (refs: string[], p = "simulator") =>
      f.worker.query<{ provider_ref: string; tenant_id: string }>(
        "select * from payments.tenants_for_refs($1, $2::text[])",
        [p, refs],
      );
    expect((await q([ref, "nope"])).rows).toEqual([{ provider_ref: ref, tenant_id: w.T }]);
    expect((await q([ref], "other")).rows).toEqual([]);
    expect((await q(Array.from({ length: 1001 }, (_, i) => `r${String(i)}`))).rows).toEqual([]);
    expect((await q(["a".repeat(201)])).rows).toEqual([]);
    expect((await q(["a\u001fb"])).rows).toEqual([]);
    expect((await q([])).rows).toEqual([]);
    await expect(
      f.pool.query("select * from payments.tenants_for_refs($1, $2::text[])", ["simulator", [ref]]),
    ).rejects.toThrow(/permission denied/);
  });

  it("14 discovery scans use the partial indexes", async () => {
    const T = uuidv7();
    await f.admin.query(
      `insert into payments.intents (tenant_id, id, amount_minor, currency, method, provider, state, expires_at, created_by,
         created_at, updated_at, provider_ref, captured_minor, captured_at, settled_minor)
       select $1, gen_random_uuid(), 100, 'USD', 'qr', 'simulator', 'succeeded', now(), $1, now(), now(), 'scan_' || g,
              100, case when g % 100 = 0 then now() else null end, 0
         from generate_series(1, 5000) g`,
      [T],
    );
    await f.admin.query(
      `insert into payments.refunds (tenant_id, id, intent_id, amount_minor, currency, reason, state, created_by, created_at,
         updated_at, settled_at)
       select $1, gen_random_uuid(), gen_random_uuid(), 100, 'USD', 'manual', case when g % 100 = 0 then 'succeeded' else 'failed' end,
              $1, now(), now(), null
         from generate_series(1, 5000) g`,
      [T],
    );
    await f.admin.query("analyze payments.intents");
    await f.admin.query("analyze payments.refunds");
    const c = await f.admin.connect();
    try {
      await c.query("set random_page_cost = 1.1");
      const range = [new Date(Date.now() - 86_400_000), new Date(Date.now() + 86_400_000)];
      const a = await c.query(`explain (format json) ${INTENT_SCAN}`, [...range, "simulator"]);
      expect(JSON.stringify(a.rows[0])).toContain("intents_unsettled_idx");
      expect(JSON.stringify(a.rows[0])).not.toContain("Seq Scan");
      const b = await c.query(`explain (format json) ${REFUND_SCAN}`, range);
      expect(JSON.stringify(b.rows[0])).toContain("refunds_unsettled_idx");
      expect(JSON.stringify(b.rows[0])).not.toContain("Seq Scan");
    } finally {
      c.release();
    }
    const due = (from: number, to: number) =>
      f.worker.query<{ t: string }>(
        "select t from payments.tenants_to_settle('simulator', $1, $2) t",
        [new Date(from), new Date(to)],
      );
    const now = Date.now();
    expect((await due(now - 86_400_000, now + 86_400_000)).rows.map((r) => r.t)).toContain(T);
    expect((await due(now - 86_400_000, now + 2 * 86_400_000)).rows).toEqual([]);
    expect((await due(now, now)).rows).toEqual([]);
  });

  it("the app role cannot write settlement columns", async () => {
    await expect(
      f.pool.query("update payments.intents set settled_minor = 1 where false"),
    ).rejects.toThrow(/permission denied/);
    await expect(
      f.pool.query("update payments.refunds set settled_at = now() where false"),
    ).rejects.toThrow(/permission denied/);
  });
});
