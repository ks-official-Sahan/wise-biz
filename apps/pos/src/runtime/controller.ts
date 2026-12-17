import { uuidv7, createHlc } from "@wise-biz/ids";
import { createSyncClient, fetchOpenStream, openLocalDb } from "@wise-biz/sync";
import { gunzipSync } from "fflate";

import {
  lookupCustomer,
  quickCreate,
  recentCustomers,
  rememberCustomer,
} from "../features/customers/model/attach.ts";
import { readLoyalty } from "../features/loyalty/model/loyalty.ts";
import {
  advanceOrder,
  completeOrder,
  loadQueue,
  withPending,
  lookupQuote,
} from "../features/orders/model/orders.ts";
import { assertNoParkedSales } from "../features/sell/model/sell-model.ts";
import {
  acceptToken,
  enforceEntitlements,
  featureEnabled,
} from "../features/shift/model/entitlement-gate.ts";
import {
  createKeyStore,
  createPullTransport,
  createPushTransport,
  createServerClock,
  createTicketSource,
  enrollDevice,
  heartbeat,
  pinLogin,
  pinLogout,
  openSigner,
  signedFetchFor,
} from "../platform/index.ts";
import { sessionSlice, uiSlice } from "../state/slices.ts";
import { bodyFontLoader } from "../ui/body-font.ts";
import { applyTenantTheme, setBodyFont } from "../ui/theme.ts";

import { HOUSEKEEP_MS, housekeep } from "./housekeeping.ts";
import { signOutDevice, singleFlight } from "./sign-out.ts";

import type { TokenRow } from "../features/shift/model/entitlement-gate.ts";
import type { QrIntent, QrPort } from "../features/tender/model/session.ts";
import type {
  DeviceIdentity,
  DeviceVault,
  FetchLike,
  Platform,
  ServerClock,
  SignedFetch,
} from "../platform/index.ts";
import type { PosStore } from "../state/store.ts";
import type { BodyFontPort } from "../ui/body-font.ts";
import type { Dataset, StorageAdapter, SyncClient, SyncHealth } from "@wise-biz/sync";

/** Datasets with a producer today; the rest are added as their modules ship. */
export const DATASETS: readonly Dataset[] = [
  "catalog",
  "prices",
  "tax",
  "promotions",
  "stock_branch",
  "loyalty",
  "theme",
  "receipt_template",
  "entitlements",
  "counts",
  "transfers",
];
const HEARTBEAT_MS = 60_000;
const POLL_MS = 45_000;

export interface ControllerDeps {
  store: PosStore;
  vault: DeviceVault;
  /** Opens the device database (expo-sqlite in the app, better-sqlite3 in tests). */
  openStorage: (deviceId: string) => Promise<StorageAdapter>;
  /** Deletes the device database after it is closed (sign-out). */
  wipeStorage: (deviceId: string) => Promise<void>;
  fetch: FetchLike;
  baseUrl: string;
  platform: Platform;
  appVersion: string;
  lowTrust: boolean;
  /** Realtime hints need a streaming fetch: web and Electron have one, React Native does not (poll only there). */
  streamingFetch?: typeof fetch;
  onError?: (err: unknown) => void;
  /** Keeps and registers the tenant's uploaded body font; without it the till shows the curated font. */
  bodyFontPort?: BodyFontPort;
}

export interface Operator {
  readonly userId: string;
  readonly name: string;
}

/** gzip -> bytes: native `DecompressionStream` where it exists (web, Node), fflate on Hermes. */
async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "undefined") {
    const stream = new Blob([bytes as BlobPart])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return gunzipSync(bytes);
}

/**
 * The app's one stateful object: boots from the vault, enrolls, starts the sync client, unlocks operators, keeps
 * the heartbeat, and turns server verdicts (revoked, quarantined) into session state. Screens only dispatch to it and
 * read the store; nothing else talks to the network.
 */
async function openSignerWithRetry(
  id: DeviceIdentity,
  vault: DeviceVault,
  attempts = 3,
): ReturnType<typeof openSigner> {
  for (let i = 1; ; i++) {
    try {
      return await openSigner(id, vault);
    } catch (err) {
      if (i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 150 * i));
    }
  }
}

export function createController(deps: ControllerDeps) {
  const { store, vault } = deps;
  const dispatch = store.dispatch;
  const report = (e: unknown) => deps.onError?.(e);
  const clock: ServerClock = createServerClock();
  let signed: SignedFetch | undefined;
  let client: SyncClient | undefined;
  let storage: { readonly adapter: StorageAdapter; readonly deviceId: string } | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let tidiedAt: number | undefined;
  let started = false;
  let themeKey = "platform";
  let bodyFamily: string | undefined;
  // themeId carries the font family too, so the layout re-renders when the font finishes loading.
  const showTheme = () =>
    dispatch(
      uiSlice.actions.setThemeId(bodyFamily === undefined ? themeKey : `${themeKey}+${bodyFamily}`),
    );
  const applyFont =
    deps.bodyFontPort === undefined
      ? undefined
      : bodyFontLoader({
          port: deps.bodyFontPort,
          download: async () => {
            if (signed === undefined) throw new Error("the till is not enrolled");
            const res = await signed("GET", "/v1/theming/font/file", {
              binary: true,
              headers: { accept: "font/*" },
            });
            if (!(res.body instanceof Uint8Array)) throw new Error("the font reply had no bytes");
            return res.body;
          },
          onChange: (family) => {
            bodyFamily = family;
            setBodyFont(family);
            showTheme();
          },
          onError: report,
        });

  const download = async (url: string): Promise<Uint8Array> => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`snapshot download failed (${String(res.status)})`);
    return new Uint8Array(await res.arrayBuffer());
  };

  /** Verifies the stored token against the pinned keys and holds the result in memory; never on the checkout path. */
  async function loadEntitlements(id: DeviceIdentity): Promise<void> {
    if (client === undefined) return;
    const r = await client.db.get<{ payload: string }>(
      "SELECT payload FROM entities WHERE dataset = 'entitlements' AND entity = 'token' AND entity_id = ?",
      [id.tenantId],
    );
    if (r === undefined) return;
    const pin = acceptToken(JSON.parse(r.payload) as TokenRow, id.entitlementKeys, id.tenantId);
    if (pin !== undefined) await vault.save({ ...id, entitlementKeys: pin });
  }

  async function startSync(id: DeviceIdentity): Promise<void> {
    if (started) return;
    started = true;
    try {
      await begin(id);
    } catch (e) {
      // A terminal that cannot open its database must say so, not sit on "getting ready" for ever. Its own reason:
      // nothing is wrong with the terminal's standing, so the copy must not send the owner to review it.
      started = false;
      report(e);
      dispatch(sessionSlice.actions.blocked("storage"));
      throw e;
    }
  }

  async function begin(id: DeviceIdentity): Promise<void> {
    const signer = await openSigner(id, vault);
    if (signer === undefined)
      throw new Error("The device key is gone; this terminal must enrol again.");
    signed = signedFetchFor(id, signer, deps.baseUrl, deps.fetch, clock.now);
    const adapter = await deps.openStorage(id.deviceId);
    storage = { adapter, deviceId: id.deviceId };
    const db = await openLocalDb(adapter);
    client = createSyncClient({
      db,
      keys: createKeyStore(signer),
      hlc: createHlc({ node: id.deviceId, now: clock.now }),
      ids: { uuidv7 },
      push: createPushTransport(signed),
      pull: createPullTransport({ signed, download }),
      gunzip,
      datasets: DATASETS,
      pollMs: POLL_MS,
      now: clock.now,
      onError: report,
      onPullEvent: (e) => {
        if ((e.type === "pulled" || e.type === "bootstrapped") && e.dataset === "theme")
          loadTheme().catch(report);
        if ((e.type === "pulled" || e.type === "bootstrapped") && e.dataset === "entitlements")
          loadEntitlements(id).catch(report);
      },
      onPushEvent: (e) => {
        if (e.type === "blocked") {
          dispatch(
            sessionSlice.actions.blocked(e.reason === "diverged" ? "diverged" : "quarantined"),
          );
        } else if (e.type === "auth_required") report(new Error("terminal signature rejected"));
      },
      ...(deps.streamingFetch
        ? {
            realtime: {
              ticket: createTicketSource(signed),
              open: fetchOpenStream(deps.streamingFetch),
            },
          }
        : {}),
    });
    // Offline cold start must not wait for the network: the loops retry on their own.
    loadTheme().catch(report);
    enforceEntitlements(true);
    loadEntitlements(id).catch(report);
    client.start().catch(report);
    heartbeatTimer = setInterval(() => {
      beat().catch(report);
    }, HEARTBEAT_MS);
    beat().catch(report);
    watchFirstSync().catch(report);
  }

  /** Applies the tenant's synced theme (or the platform one) and font, and bumps ui.themeId so the layout re-renders. */
  async function loadTheme(): Promise<void> {
    if (client === undefined) return;
    const rows = await client.db.all<{ entity: string; payload: string }>(
      "SELECT entity, payload FROM entities WHERE dataset = 'theme' AND entity IN ('theme', 'font') AND entity_id = 'tenant'",
    );
    themeKey = applyTenantTheme(rows.find((r) => r.entity === "theme")?.payload);
    showTheme();
    // Never awaited: the download runs in the background and the curated font shows until it lands.
    applyFont?.(rows.find((r) => r.entity === "font")?.payload);
  }

  /** Moves enrolled -> locked once every dataset has its first snapshot. */
  async function watchFirstSync(): Promise<void> {
    for (;;) {
      if (client === undefined) return;
      const h = await client.health();
      if (h.pendingBootstrap.length === 0) {
        dispatch(sessionSlice.actions.ready());
        return;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  async function beat(): Promise<void> {
    if (signed === undefined || client === undefined) return;
    const h = await client.health();
    const operatorId = store.getState().session.operator?.userId;
    const reply = await heartbeat(signed, clock, {
      appVersion: deps.appVersion,
      unsyncedCount: h.unsyncedCount,
      oldestUnsyncedAt:
        h.oldestUnsyncedAt === undefined ? null : new Date(h.oldestUnsyncedAt).toISOString(),
      connection: "unknown",
      ...(operatorId === undefined ? {} : { operatorId }),
    });
    // Pruning goes by age, so it waits for a heartbeat: the clock has the server's time by then, not a wrong device date.
    const now = clock.now();
    if (tidiedAt === undefined || now - tidiedAt >= HOUSEKEEP_MS) {
      tidiedAt = now;
      housekeep(client, now).catch(report);
    }
    if (reply.status === "revoked" || reply.status === "blacklisted") {
      // The owner removed this terminal. Unsynced commands stay in the local database for a support export.
      try {
        await stop();
        dispatch(sessionSlice.actions.blocked("revoked"));
      } finally {
        await vault.clear();
      }
    } else if (reply.status === "suspended") {
      dispatch(sessionSlice.actions.blocked("suspended"));
    }
  }

  async function stop(): Promise<void> {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
    await client?.stop();
    client = undefined;
    started = false;
  }

  async function qrCall(method: "GET" | "POST", path: string, body?: unknown): Promise<QrIntent> {
    if (signed === undefined) throw new Error("terminal is not enrolled");
    const r = await signed<QrIntent>(method, path, body === undefined ? undefined : { body });
    return r.body;
  }

  return {
    clock,
    /** Reads the vault and decides where the app starts. */
    async boot(): Promise<void> {
      let id = await vault.load();
      // An identity whose key is gone (the browser cleared its key store) cannot sign anything: start again at enrolment.
      // A storage error (a blocked or busy IndexedDB) is retried a few times and never treated as a missing key: the
      // identity stays, and the failure surfaces so a restart can recover. Only a clean "no such key" clears it.
      if (id !== undefined && (await openSignerWithRetry(id, vault)) === undefined) {
        await vault.clear();
        id = undefined;
      }
      dispatch(
        sessionSlice.actions.booted({
          device:
            id === undefined
              ? null
              : { deviceId: id.deviceId, tenantId: id.tenantId, branchId: id.branchId, name: "" },
          lowTrust: deps.lowTrust,
        }),
      );
      if (id === undefined) return;
      await startSync(id);
      // A terminal that never finished its first sync goes back to the progress screen, not the PIN pad.
      const h = await client?.health();
      if (h !== undefined && h.pendingBootstrap.length > 0) {
        dispatch(
          sessionSlice.actions.enrolled({
            deviceId: id.deviceId,
            tenantId: id.tenantId,
            branchId: id.branchId,
            name: "",
          }),
        );
        watchFirstSync().catch(report);
      }
    },
    async enroll(code: string): Promise<void> {
      const device = await enrollDevice({
        baseUrl: deps.baseUrl,
        code,
        platform: deps.platform,
        appVersion: deps.appVersion,
        vault,
        fetch: deps.fetch,
        now: clock.now,
      });
      dispatch(
        sessionSlice.actions.enrolled({
          deviceId: device.deviceId,
          tenantId: device.tenantId,
          branchId: device.branchId,
          name: device.name,
        }),
      );
      const id = await vault.load();
      if (id !== undefined) await startSync(id);
    },
    /** Operators this terminal knows about (the synced policy snapshot; empty until that dataset has a producer). */
    async operators(): Promise<Operator[]> {
      if (client === undefined) return [];
      const rows = await client.db.all<{ payload: string }>(
        "SELECT payload FROM entities WHERE dataset = 'policy_snapshot' AND entity = 'operator' ORDER BY entity_id",
      );
      const out: Operator[] = [];
      for (const r of rows) {
        try {
          const v = JSON.parse(r.payload) as Partial<Operator>;
          if (typeof v.userId === "string" && typeof v.name === "string")
            out.push({ userId: v.userId, name: v.name });
        } catch (e) {
          report(e);
        }
      }
      return out;
    },
    async unlock(userId: string, pin: string): Promise<void> {
      if (signed === undefined) throw new Error("terminal is not enrolled");
      const s = await pinLogin(signed, userId, pin);
      dispatch(sessionSlice.actions.unlocked(s));
    },
    async lock(): Promise<void> {
      dispatch(sessionSlice.actions.locked());
      if (signed !== undefined) await pinLogout(signed).catch(report);
    },
    /** Refused while commands are unsynced: signing out would strand them. A second tap joins the first. */
    signOut: singleFlight(async (): Promise<void> => {
      const opened = storage;
      const live = client;
      await signOutDevice({
        // Both checks are queued on the database together, so the final pair still lands before the close.
        outbox: live && {
          assertSafeToSignOut: () =>
            Promise.all([
              live.outbox.assertSafeToSignOut(),
              assertNoParkedSales(live.db, clock.now()),
            ]).then(() => undefined),
        },
        // The queued database when sync runs. When sync failed to start after opening the file, close the bare adapter
        // (best effort: it may already be closed) so the next enrollment can open its own file.
        db: live?.db ?? (opened && { close: () => opened.adapter.close().catch(report) }),
        stop,
        wipe: () => (opened === undefined ? Promise.resolve() : deps.wipeStorage(opened.deviceId)),
        reopen: async () => {
          // The sell screen holds the closed database until the operator signs in again, so lock first.
          dispatch(sessionSlice.actions.locked());
          const id = await vault.load();
          // startSync reports and shows its own failure; the sign-out error is the one the caller needs.
          if (id !== undefined) await startSync(id).catch(() => undefined);
        },
        clearVault: () => vault.clear(),
      });
      storage = undefined;
      dispatch(sessionSlice.actions.reset());
    }),
    health: (): Promise<SyncHealth> =>
      client === undefined
        ? Promise.resolve({
            unsyncedCount: 0,
            oldestUnsyncedAt: undefined,
            lagMs: 0,
            push: "idle",
            pendingBootstrap: DATASETS,
          })
        : client.health(),
    /** Local database and in-memory indexes for the sell screen; undefined until sync has started. */
    sellDeps():
      | {
          db: SyncClient["db"];
          indexes: SyncClient["indexes"];
          branchId: string;
          transaction: SyncClient["transaction"];
        }
      | undefined {
      const branchId = store.getState().session.device?.branchId;
      if (client === undefined || branchId === undefined) return undefined;
      return {
        db: client.db,
        indexes: client.indexes,
        branchId,
        transaction: client.transaction.bind(client),
      };
    },
    /**
     * Customer attach for the till. `lookup` is the only call that uses the network and it fails soft; the rest run
     * against the local database. Before sync has started they are inert (no recents, no loyalty view).
     */
    customers: {
      lookup: (q: { phone?: string; email?: string }) => {
        const s = signed;
        return lookupCustomer(
          s === undefined ? undefined : (body) => s("POST", "/v1/customers/lookup", { body }),
          q,
        ).then(async (r) => {
          if (r.ok && client !== undefined) await rememberCustomer(client.db, r.customer);
          return r;
        });
      },
      quickCreate: (input: { displayName: string; phone?: string; email?: string }) => {
        if (client === undefined) return Promise.reject(new Error("terminal is not ready"));
        return quickCreate({ transaction: client.transaction.bind(client), newId: uuidv7 }, input);
      },
      recent: () => (client === undefined ? Promise.resolve([]) : recentCustomers(client.db)),
      /** Remember a customer attached by card scan or pick, so it shows by name next time. */
      remember: (c: { id: string; displayName: string }) =>
        client === undefined ? Promise.resolve() : rememberCustomer(client.db, c),
      loyalty: (customerId: string) =>
        client === undefined
          ? Promise.resolve(undefined)
          : featureEnabled("loyalty")
            ? readLoyalty(client.db, customerId, clock.now())
            : Promise.resolve(undefined),
    },
    /**
     * Order queue and quote lookup are the only online calls of the orders feature and fail soft. The two steps are
     * queued commands: they write to the local outbox and sync when the terminal is online.
     */
    orders: {
      queue: async () => {
        const s = signed;
        const r = await loadQueue(s === undefined ? undefined : (path) => s("GET", path));
        if (!r.ok || client === undefined) return r;
        return {
          ok: true as const,
          orders: withPending(r.orders, await client.outbox.allPending()),
        };
      },
      quote: (no: string) => {
        const s = signed;
        return lookupQuote(s === undefined ? undefined : (path) => s("GET", path), no);
      },
      advance: (input: Parameters<typeof advanceOrder>[1]) =>
        client === undefined
          ? Promise.reject(new Error("terminal is not ready"))
          : advanceOrder({ transaction: client.transaction.bind(client) }, input),
      complete: (input: Parameters<typeof completeOrder>[1]) =>
        client === undefined
          ? Promise.reject(new Error("terminal is not ready"))
          : completeOrder({ transaction: client.transaction.bind(client) }, input),
    },
    /** QR tender: the till's terminal intents on the payments service. Online only; the session retries and polls. */
    qr: {
      open: (body: { id: string; amountMinor: number; currency: string }) =>
        qrCall("POST", "/v1/payments/terminal/intents", body),
      get: (id: string) => qrCall("GET", `/v1/payments/terminal/intents/${id}`),
      cancel: (id: string) => qrCall("POST", `/v1/payments/terminal/intents/${id}/cancel`),
    } satisfies QrPort,
    nudge: (): void => {
      client?.nudge();
    },
    stop,
  };
}

export type Controller = ReturnType<typeof createController>;
