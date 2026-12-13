import { generateKeyPair, sign } from "@wise-biz/crypto";
import { createHlc, uuidv7 } from "@wise-biz/ids";
import { createOutbox, openLocalDb, StorageClosedError } from "@wise-biz/sync";
import { describe, expect, it } from "vitest";

import { assertNoParkedSales, ParkedSalesError } from "../src/features/sell/model/sell-model.ts";
import { signOutDevice, singleFlight } from "../src/runtime/sign-out.ts";

import { betterSqliteAdapter } from "./support/better-sqlite.ts";

async function till() {
  const db = await openLocalDb(betterSqliteAdapter());
  const kp = generateKeyPair();
  const outbox = createOutbox({
    db,
    keys: {
      publicKey: () => Promise.resolve(kp.publicKey),
      sign: (m) => Promise.resolve(sign(m, kp.secretKey)),
    },
    hlc: createHlc({ node: "dev-1" }),
    ids: { uuidv7 },
  });
  const sale = () =>
    outbox.transaction(async (tx) => {
      await tx.enqueue("complete_sale", { saleId: uuidv7() });
    });
  return { db, outbox, sale };
}

function steps(o: { wipeFails?: boolean; onStop?: () => void } = {}) {
  const calls: string[] = [];
  return {
    calls,
    stop: () => {
      calls.push("stop");
      o.onStop?.();
      return Promise.resolve();
    },
    wipe: () => {
      calls.push("wipe");
      return o.wipeFails === true ? Promise.reject(new Error("disk")) : Promise.resolve();
    },
    reopen: () => {
      calls.push("reopen");
      return Promise.resolve();
    },
    clearVault: () => {
      calls.push("vault");
      return Promise.resolve();
    },
  };
}

describe("sign-out", () => {
  it("with nothing unsynced: stops sync, closes and deletes the database, then forgets the identity", async () => {
    const t = await till();
    const s = steps();
    await signOutDevice({ ...s, outbox: t.outbox, db: t.db });
    expect(s.calls).toEqual(["stop", "wipe", "vault"]);
    await expect(t.db.all("SELECT 1")).rejects.toBeInstanceOf(StorageClosedError);
  });

  it("unsynced commands stop sign-out before anything is stopped, closed or deleted", async () => {
    const t = await till();
    await t.sale();
    const s = steps();
    await expect(signOutDevice({ ...s, outbox: t.outbox, db: t.db })).rejects.toThrow();
    expect(s.calls).toEqual([]);
    await expect(t.db.all("SELECT 1")).resolves.toHaveLength(1);
  });

  it("a sale queued while sync stops is counted: sign-out fails, nothing is deleted, the till reopens", async () => {
    const t = await till();
    let pending: Promise<void> | undefined;
    const s = steps({
      onStop: () => {
        pending = t.sale();
      },
    });
    await expect(signOutDevice({ ...s, outbox: t.outbox, db: t.db })).rejects.toThrow();
    await pending;
    expect(s.calls).toEqual(["stop", "reopen"]);
  });

  it("a sale that arrives right after the final check is refused, never written and deleted unseen", async () => {
    const t = await till();
    let checks = 0;
    let late: Promise<void> | undefined;
    const outbox = {
      assertSafeToSignOut: () => {
        const check = t.outbox.assertSafeToSignOut();
        checks += 1;
        // The next tick after the final check: any await before the close would let this sale in first.
        if (checks === 2)
          queueMicrotask(() => {
            late = t.sale();
          });
        return check;
      },
    };
    const s = steps();
    await signOutDevice({ ...s, outbox, db: t.db });
    await expect(late).rejects.toBeInstanceOf(StorageClosedError);
    expect(s.calls).toEqual(["stop", "wipe", "vault"]);
  });

  it("parked sales stop sign-out: they live only in the database it would delete", async () => {
    const t = await till();
    const now = 1_000_000_000_000;
    await t.db.run("INSERT INTO drafts (id, operator_id, updated_at, body) VALUES (?, ?, ?, ?)", [
      "park-1",
      "u1",
      now - 60_000,
      JSON.stringify({ lines: [] }),
    ]);
    // A cart parked over 12 hours ago is expired and never shown, so it does not block.
    await t.db.run("INSERT INTO drafts (id, operator_id, updated_at, body) VALUES (?, ?, ?, ?)", [
      "park-old",
      "u1",
      now - 13 * 60 * 60 * 1000,
      JSON.stringify({ lines: [] }),
    ]);
    const outbox = {
      assertSafeToSignOut: () =>
        Promise.all([t.outbox.assertSafeToSignOut(), assertNoParkedSales(t.db, now)]).then(
          () => undefined,
        ),
    };
    const s = steps();
    const err = await signOutDevice({ ...s, outbox, db: t.db }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ParkedSalesError);
    expect((err as ParkedSalesError).count).toBe(1);
    expect(s.calls).toEqual([]);

    await t.db.run("DELETE FROM drafts WHERE id = ?", ["park-1"]);
    await signOutDevice({ ...s, outbox, db: t.db });
    expect(s.calls).toEqual(["stop", "wipe", "vault"]);
  });

  it("a failed delete reopens the till and keeps the identity, so sign-out can be retried", async () => {
    const t = await till();
    const s = steps({ wipeFails: true });
    await expect(signOutDevice({ ...s, outbox: t.outbox, db: t.db })).rejects.toThrow("disk");
    expect(s.calls).toEqual(["stop", "wipe", "reopen"]);
  });

  it("keeps a database this run never checked (sync not started), closes it and still signs out", async () => {
    let closed = false;
    const s = steps();
    await signOutDevice({
      ...s,
      outbox: undefined,
      db: {
        close: () => {
          closed = true;
          return Promise.resolve();
        },
      },
    });
    expect(closed).toBe(true);
    expect(s.calls).toEqual(["stop", "vault"]);
  });

  it("a second tap while signing out joins the first: one delete, no reopen", async () => {
    const t = await till();
    const s = steps();
    const signOut = singleFlight(() => signOutDevice({ ...s, outbox: t.outbox, db: t.db }));
    await Promise.all([signOut(), signOut()]);
    expect(s.calls).toEqual(["stop", "wipe", "vault"]);
  });
});
