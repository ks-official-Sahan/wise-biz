import { uuidv7 } from "@wise-biz/ids";
import { encodeEscPos } from "@wise-biz/receipt";
import { UnsyncedWorkError } from "@wise-biz/sync";
import { Button, ListRow, Sheet, Text, createStyles, useToast } from "@wise-biz/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useStore } from "react-redux";

import { getDesktop } from "../../runtime/desktop.ts";
import { configuredDevices } from "../../runtime/devices.ts";
import { reportError } from "../../runtime/report.ts";
import { SyncChip } from "../../ui/chrome.tsx";
import { useController } from "../../ui/context.tsx";
import { useAppSelector } from "../../ui/hooks.ts";
import { COUNT_PERMISSION } from "../counts/model/counts.ts";
import { CountSheet } from "../counts/ui/CountSheet.tsx";
import { customerLabel, joinByPhone } from "../customers/model/attach.ts";
import { CustomerSheet } from "../customers/ui/CustomerSheet.tsx";
import { DevicesSheet } from "../devices/DevicesSheet.tsx";
import { displayStateFor } from "../devices/model/display-state.ts";
import { keepsChange } from "../loyalty/model/loyalty.ts";
import { OperationsSheet } from "../operations/OperationsSheet.tsx";
import { OrderQueueSheet } from "../orders/ui/OrderQueueSheet.tsx";
import { QuoteSheet } from "../orders/ui/QuoteSheet.tsx";
import { OverrideSheet } from "../overrides/OverrideSheet.tsx";
import { unavailableOverridePort } from "../overrides/port.ts";
import { zReportDoc } from "../shift/model/z-print.ts";
import { commitSale, loadLocations } from "../tender/model/commit.ts";
import { receiptJob } from "../tender/model/drawer.ts";
import { loadFxRates } from "../tender/model/fx.ts";
import { buildReceiptDoc } from "../tender/model/receipt-doc.ts";
import { loadReceiptLogo, loadReceiptTemplate } from "../tender/model/receipt-template.ts";
import { createTenderSession } from "../tender/model/session.ts";
import { TenderSheet } from "../tender/ui/TenderSheet.tsx";
import { RECEIVE_PERMISSION } from "../transfers/model/transfers.ts";
import { ReceiveSheet } from "../transfers/ui/ReceiveSheet.tsx";

import { toQty4 } from "./model/qty.ts";
import { permissionsOf } from "./model/rules.ts";
import { ParkedSalesError } from "./model/sell-model.ts";
import { Catalog, SellView } from "./ui/SellView.tsx";
import { useSell } from "./useSell.ts";
import { useWedgeScanner } from "./useWedge.ts";

import type { EditResult, ParkedSale, QuoteLoad } from "./model/sell-model.ts";
import type { PosStore } from "../../state/store.ts";
import type { RecentCustomer } from "../customers/model/attach.ts";
import type { LoyaltyView } from "../loyalty/model/loyalty.ts";
import type { OverridePort } from "../overrides/port.ts";
import type { QuickItem, SellTotals, SellViewProps } from "./ui/types.ts";
import type { FxOption } from "../tender/model/fx.ts";
import type { TenderSession, TenderState } from "../tender/model/session.ts";

const useStyles = createStyles((t) => ({
  root: { flex: 1 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: t.space[2],
    paddingHorizontal: t.space[4],
    paddingVertical: t.space[2],
    backgroundColor: t.color.surfaceRaised,
    borderBottomWidth: 1,
    borderColor: t.color.border,
  },
  barActions: { flexDirection: "row", gap: t.space[2], alignItems: "center" },
  sheetBody: { padding: t.space[4], gap: t.space[3], maxHeight: 520 },
}));

/** The browser's own connection flag; React Native has none, so it counts as online there (sync reports the rest). */
const browserOnline = (): boolean =>
  (globalThis as { navigator?: { onLine?: boolean } }).navigator?.onLine !== false;

const RECEIPT_BASE = process.env.EXPO_PUBLIC_RECEIPT_BASE_URL as string | undefined;

const EMPTY_TOTALS = (currency: string): SellTotals => ({
  subtotalMinor: 0,
  discountMinor: 0,
  taxMinor: 0,
  totalMinor: 0,
  itemCount: 0,
  currency,
});

type OverrideEdit = Extract<EditResult, { type: "needs_override" }>;

const ageLabel = (ms: number): string => {
  const min = Math.max(0, Math.round(ms / 60_000));
  return min < 1
    ? "just now"
    : min < 60
      ? `${String(min)} min ago`
      : `${String(Math.round(min / 60))} h ago`;
};

/**
 * The sell screen wired to local data: scanner anywhere on the screen, search, quick keys, cart edits with the undo and
 * supervisor rules, park and resume. Payment (F9) arrives in P1-10; until then Pay says so.
 */
export function SellScreen({
  port = unavailableOverridePort,
  locale = "en-US",
}: {
  port?: OverridePort;
  locale?: string;
}) {
  const s = useStyles();
  const toast = useToast();
  const controller = useController();
  const sell = useSell();
  const store = useStore() as unknown as PosStore;
  const { model, pricing } = sell;
  const leftHanded = useAppSelector((st) => st.ui.leftHanded);
  const operatorId = useAppSelector((st) => st.session.operator?.userId) ?? "";
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [quick, setQuick] = useState<QuickItem[]>([]);
  const [override, setOverride] = useState<OverrideEdit>();
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [opsOpen, setOpsOpen] = useState(false);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const desktop = useMemo(() => getDesktop(), []);
  const [parkedOpen, setParkedOpen] = useState(false);
  const [customerOpen, setCustomerOpen] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [countOpen, setCountOpen] = useState(false);
  const [receiveOpen, setReceiveOpen] = useState(false);
  const canReceive = useAppSelector((st) =>
    permissionsOf(st.session.operator?.permissions).has(RECEIVE_PERMISSION),
  );
  const canCount = useAppSelector((st) =>
    permissionsOf(st.session.operator?.permissions).has(COUNT_PERMISSION),
  );
  const canFulfil = useAppSelector((st) =>
    permissionsOf(st.session.operator?.permissions).has("orders:fulfil"),
  );
  const customerId = useAppSelector((st) => st.cart.customerId);
  const [customerInfo, setCustomerInfo] = useState<{
    id: string;
    name: string;
    loyalty?: LoyaltyView;
  }>();
  // Only the info for the customer currently on the cart counts; a stale entry for another id is ignored.
  const info = customerInfo?.id === customerId ? customerInfo : undefined;
  const [parked, setParked] = useState<ParkedSale[]>([]);
  const [parkedAt, setParkedAt] = useState(0);
  const searchSeq = useRef(0);
  const devices = useMemo(() => configuredDevices(), []);
  const device = useAppSelector((st) => st.session.device);
  const [tender, setTender] = useState<{
    session: TenderSession;
    state: TenderState;
    payable: number;
    fx: readonly FxOption[];
    /** The cart's customer when payment started; keeping change as points without one asks for a mobile number. */
    customerId: string | null;
  }>();

  const tenderState = tender?.state;
  useEffect(() => {
    if (desktop === undefined || !pricing) return;
    const next = displayStateFor({
      lines: pricing.lines,
      totals: pricing.totals,
      tender: tenderState,
    });
    (next === null ? desktop.display.clear() : desktop.display.show(next)).catch(reportError);
  }, [desktop, pricing, tenderState]);

  // The attached customer's label and loyalty view, read from local data once per attach (not per line): no network.
  useEffect(() => {
    if (customerId === null) return;
    let live = true;
    Promise.all([controller.customers.recent(), controller.customers.loyalty(customerId)])
      .then(([recents, loyalty]) => {
        if (live)
          setCustomerInfo({
            id: customerId,
            name: customerLabel(customerId, recents),
            ...(loyalty === undefined ? {} : { loyalty }),
          });
      })
      .catch(reportError);
    return () => {
      live = false;
    };
  }, [controller, customerId]);

  const say = useCallback(
    (message: string, tone: "info" | "danger" | "success" = "info") => {
      toast.show({ message, tone });
    },
    [toast],
  );

  // Favorites: the first products by id until per-terminal layouts are synced (P1-14).
  const loadQuick = useCallback(
    async (text: string) => {
      if (model === undefined) return;
      const seq = ++searchSeq.current;
      const hits = text.trim() === "" ? await model.favorites(24) : await model.search(text);
      const items: QuickItem[] = [];
      for (const h of hits) {
        const price = await model.ctx.price(h.variantId);
        if (price !== undefined) items.push({ id: h.variantId, name: h.name, priceMinor: price });
      }
      if (seq === searchSeq.current) setQuick(items);
    },
    [model],
  );

  useEffect(() => {
    loadQuick(query).catch(reportError);
    // Re-run when the model appears or prices refresh, not on every keystroke (SearchField debounces onSearch).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, sell.rev]);

  const refreshParked = useCallback(() => {
    model
      ?.parked()
      .then((list) => {
        setParked(list);
        setParkedAt(Date.now());
      })
      .catch(reportError);
  }, [model]);
  useEffect(refreshParked, [refreshParked]);

  const onScanned = useCallback(
    (code: string) => {
      if (model === undefined) return;
      // The first key of a burst reaches a focused field before the burst is recognised: clear it.
      setQuery("");
      model
        .scan(code)
        .then((r) => {
          if (r.type === "unknown") {
            // Inline path from ux.md: unknown barcode -> search with it, so the cashier can pick or add a quick item.
            setQuery(code);
            loadQuick(code).catch(reportError);
            say(`Barcode ${code} not found. Search below or add a quick item.`, "danger");
          } else if (r.type === "no_price")
            say(`${r.name} has no price on this terminal.`, "danger");
          else if (r.type === "not_ready") say("Prices are still downloading.", "info");
          else if (r.type === "customer") say("Customer attached.", "success");
        })
        .catch(reportError);
    },
    [loadQuick, model, say],
  );
  useWedgeScanner(
    onScanned,
    model !== undefined &&
      override === undefined &&
      !catalogOpen &&
      !opsOpen &&
      !devicesOpen &&
      !parkedOpen &&
      !customerOpen &&
      !ordersOpen &&
      !quoteOpen &&
      !countOpen &&
      !receiveOpen &&
      tender === undefined,
  );

  const edit = (r: EditResult) => {
    if (r.type === "needs_override") setOverride(r);
  };

  const pay = useCallback(() => {
    const p = model?.pricing();
    const deps = controller.sellDeps();
    const ctx = model?.ctx.current;
    if (model === undefined || deps === undefined || ctx === undefined) return;
    if (p?.priced === undefined || p.lines.length === 0) {
      say(p?.error ?? "Add an item first.", "info");
      return;
    }
    const pricing = p;
    // Everything the sale is made of is read now, in one go: an edit while locations load cannot split lines from totals.
    const st = store.getState();
    const lines = st.cart.ids.flatMap((i) => {
      const l = st.cart.entities[i];
      return l === undefined ? [] : [l];
    });
    const { customerId, approvals, note, quoteId } = st.cart;
    const operator = st.session.operator?.userId ?? "";
    const saleId = uuidv7();
    Promise.all([
      loadLocations(deps.db),
      loadReceiptTemplate(deps.db, deps.branchId).then(async (layout) => ({
        ...layout,
        // The logo is decoration: a bad row prints the receipt without it.
        logo: await loadReceiptLogo(deps.db, layout.width).catch(() => undefined),
      })),
      // Foreign cash is optional: a bad rate row must never block taking payment.
      loadFxRates(deps.db, pricing.totals.currency, Date.now()).catch((): FxOption[] => []),
      // Change to points is optional too (ADR 0037): a bad settings row only hides the offer.
      keepsChange(deps.db, pricing.totals.currency).catch(() => false),
    ])
      .then(([locations, layout, fx, keepOffer]) => {
        if (!locations.ready) {
          say(
            "This branch has no stock location yet. Wait for the first sync to finish.",
            "danger",
          );
          return;
        }
        const printer = devices.printer;
        const storeName =
          device?.name === undefined || device.name === "" ? "Receipt" : device.name;
        const session = createTenderSession({
          payableMinor: pricing.totals.totalMinor,
          currency: pricing.totals.currency,
          saleRef: saleId,
          adapter: devices.adapter,
          online: browserOnline,
          newId: uuidv7,
          qr: controller.qr,
          keepOffer,
          commit: (tenders, id, joined) =>
            commitSale(
              {
                transaction: deps.transaction,
                ctx,
                now: Date.now,
                newId: uuidv7,
                locationOf: locations.locationOf,
                operatorId: operator,
              },
              {
                pricing,
                cart: lines,
                tenders,
                customerId: joined ?? customerId,
                approvals,
                saleId: id,
                quoteId,
              },
            ),
          print:
            printer === undefined
              ? undefined
              : (sale, tenders) =>
                  printer.write(
                    receiptJob(
                      encodeEscPos(
                        buildReceiptDoc({
                          sale,
                          pricing,
                          cart: lines,
                          tenders,
                          store: {
                            name: storeName,
                            invoicePrefix: layout.invoicePrefix,
                            ...(layout.footer === undefined ? {} : { footer: layout.footer }),
                            ...(layout.blocks === undefined ? {} : { blocks: layout.blocks }),
                          },
                          ...(RECEIPT_BASE === undefined ? {} : { receiptBaseUrl: RECEIPT_BASE }),
                          locale,
                          note,
                        }),
                        {
                          width: layout.width,
                          ...(layout.logo === undefined ? {} : { logo: layout.logo }),
                        },
                      ),
                      tenders,
                    ),
                  ),
          onChange: (state) => {
            setTender((t) => (t?.session !== session ? t : { ...t, state }));
          },
        });
        setTender({
          session,
          state: session.state(),
          payable: pricing.totals.totalMinor,
          fx,
          customerId,
        });
      })
      .catch(reportError);
  }, [controller, device, devices, locale, model, say, store]);

  const view: SellViewProps = {
    lines: pricing?.lines ?? [],
    totals: pricing?.totals ?? EMPTY_TOTALS(sell.currency ?? "USD"),
    categories: [{ key: "all", label: "All products" }],
    category,
    quickItems: quick,
    query,
    leftHanded,
    locale,
    onQuery: setQuery,
    onSearch: (text: string) => {
      loadQuick(text).catch(reportError);
    },
    onCategory: setCategory,
    onAddQuick: (id: string) => {
      model
        ?.addVariant(id, "1")
        .then((r) => {
          if (r.type === "no_price") say(`${r.name} has no price on this terminal.`, "danger");
        })
        .catch(reportError);
      setCatalogOpen(false);
    },
    onQty: (id: string, qty: number) => {
      if (model !== undefined && toQty4(String(qty)) !== undefined)
        edit(model.changeQty(id, String(qty)));
    },
    onRemove: (id: string) => {
      if (model !== undefined) edit(model.remove(id));
    },
    onPark: () => {
      model
        ?.park()
        .then((id) => {
          if (id === undefined) say("Nothing to park.", "info");
          else {
            say("Sale parked.", "success");
            refreshParked();
          }
        })
        .catch(reportError);
    },
    onCustomer: () => {
      setCustomerOpen(true);
    },
    customer:
      info === undefined
        ? undefined
        : {
            name: info.name,
            ...(info.loyalty?.enabled === true ? { points: info.loyalty.balance } : {}),
          },
    onPay: pay,
    onScan: () => {
      say("Camera scanning is not available on this device. Use the scanner or search.", "info");
    },
    onShowCatalog: () => {
      setCatalogOpen(true);
    },
    parkedCount: parked.length,
    onShowParked: () => {
      refreshParked();
      setParkedOpen(true);
    },
  };

  return (
    <View style={s.root}>
      <View style={s.bar}>
        <SyncChip />
        {pricing?.error === undefined ? null : (
          <View role="alert">
            <Text variant="caption" tone="danger" testID="sell-price-error">
              {pricing.error}
            </Text>
          </View>
        )}
        {sell.ready ? null : (
          <Text variant="caption" tone="muted" testID="sell-waiting">
            Waiting for prices
          </Text>
        )}
        <View style={s.barActions}>
          {desktop === undefined ? null : (
            <Button
              label="Devices"
              variant="ghost"
              onPress={() => {
                setDevicesOpen(true);
              }}
              testID="devices"
            />
          )}
          <Button
            label="Orders"
            variant="ghost"
            onPress={() => {
              setOrdersOpen(true);
            }}
            testID="orders"
          />
          <Button
            label="Quote #"
            variant="ghost"
            onPress={() => {
              setQuoteOpen(true);
            }}
            testID="quote"
          />
          {canCount ? (
            <Button
              label="Count"
              variant="ghost"
              onPress={() => {
                setCountOpen(true);
              }}
              testID="count"
            />
          ) : null}
          {canReceive ? (
            <Button
              label="Receive"
              variant="ghost"
              onPress={() => {
                setReceiveOpen(true);
              }}
              testID="receive"
            />
          ) : null}
          <Button
            label="Till"
            variant="ghost"
            onPress={() => {
              setOpsOpen(true);
            }}
            testID="till"
          />
          <Button
            label="Lock"
            variant="ghost"
            onPress={() => {
              controller.lock().catch(reportError);
            }}
            testID="lock"
          />
          <Button
            label="Sign out"
            variant="ghost"
            onPress={() => {
              controller.signOut().catch((e: unknown) => {
                reportError(e);
                say(
                  e instanceof UnsyncedWorkError
                    ? "Sales are still waiting to sync. Connect to the network and try again."
                    : e instanceof ParkedSalesError
                      ? `${String(e.count)} parked ${e.count === 1 ? "sale is" : "sales are"} on this till. Finish or clear ${e.count === 1 ? "it" : "them"}, then sign out.`
                      : "Could not sign out. Enter your PIN, then try again.",
                  "danger",
                );
              });
            }}
            testID="sign-out"
          />
        </View>
      </View>
      <SellView {...view} />

      <Sheet
        visible={catalogOpen}
        title="Products"
        onClose={() => {
          setCatalogOpen(false);
        }}
      >
        <ScrollView style={s.sheetBody}>
          <Catalog {...view} />
        </ScrollView>
      </Sheet>

      <Sheet
        visible={parkedOpen}
        title="Parked sales"
        onClose={() => {
          setParkedOpen(false);
        }}
        testID="parked-sheet"
      >
        <ScrollView style={s.sheetBody}>
          {parked.length === 0 ? <Text tone="muted">No parked sales.</Text> : null}
          {parked.map((p) => (
            <ListRow
              key={p.id}
              title={`${String(p.itemCount)} items`}
              subtitle={ageLabel(parkedAt - p.updatedAt)}
              onPress={() => {
                model
                  ?.resume(p.id)
                  .then((ok) => {
                    if (!ok) say("That sale expired and was removed.", "danger");
                    setParkedOpen(false);
                    refreshParked();
                  })
                  .catch(reportError);
              }}
            />
          ))}
        </ScrollView>
      </Sheet>

      {tender === undefined ? null : (
        <TenderSheet
          visible
          state={tender.state}
          payableMinor={tender.payable}
          currency={sell.currency ?? "USD"}
          locale={locale}
          cardAvailable={devices.adapter !== undefined}
          points={
            customerId === null || info?.loyalty?.enabled !== true
              ? undefined
              : {
                  view: info.loyalty,
                  customerId,
                  onRedeem: (amountMinor) => {
                    // Re-check the cap against live session state: a double tap can beat the re-render.
                    // Points per tender round up, matching readLoyalty, so a part-point tender never undercounts.
                    const view = info.loyalty;
                    if (view === undefined) return;
                    const pv = view.pointValueMinor;
                    const used = tender.session
                      .state()
                      .tenders.reduce(
                        (n, t) => (t.kind === "loyalty" ? n + Math.ceil(t.amountMinor / pv) : n),
                        0,
                      );
                    if (used + Math.ceil(amountMinor / pv) > view.capPoints) return;
                    tender.session.addLoyalty(amountMinor).catch(reportError);
                  },
                }
          }
          onCash={(m) => {
            tender.session.addCash(m).catch(reportError);
          }}
          keep={{
            customerAttached: tender.customerId !== null,
            onKeep: async (minor, phone) => {
              const id =
                phone === undefined
                  ? tender.customerId
                  : (await joinByPhone(controller.customers, phone)).id;
              // A refused keep (amount over the change, phase moved on) must show, not leave the panel waiting.
              if (id === null || !(await tender.session.keep(minor, id)))
                throw new Error("change not kept");
            },
            onSkip: () => {
              tender.session.skipKeep().catch(reportError);
            },
          }}
          fx={tender.fx}
          onForeignCash={(f) => {
            tender.session.addForeignCash(f).catch(reportError);
          }}
          onCard={() => {
            tender.session.takeCard().catch(reportError);
          }}
          onCancelCard={() => {
            tender.session.cancelCard();
          }}
          onRemove={(id) => {
            tender.session.removeTender(id);
          }}
          onRetrySave={() => {
            tender.session.retrySave().catch(reportError);
          }}
          onClearCardBlock={() => {
            tender.session.clearCardBlock();
          }}
          qr={{
            onPay: () => {
              tender.session.takeQr().catch(reportError);
            },
            onCancel: () => {
              tender.session.cancelQr();
            },
            onClearBlock: () => {
              tender.session.clearQrBlock();
            },
          }}
          onReprint={() => {
            tender.session.reprint().catch(reportError);
          }}
          onClose={() => {
            setTender(undefined);
          }}
          onNewSale={() => {
            const done = tender.state.phase === "done";
            setTender(undefined);
            if (done) model?.finish().catch(reportError);
          }}
        />
      )}

      <OrderQueueSheet
        visible={ordersOpen}
        orders={controller.orders}
        operatorId={operatorId}
        canFulfil={canFulfil}
        locale={locale}
        onChanged={(message) => {
          say(message, "success");
        }}
        onClose={() => {
          setOrdersOpen(false);
        }}
      />

      <ReceiveSheet
        visible={receiveOpen}
        operatorId={operatorId}
        onClose={() => {
          setReceiveOpen(false);
        }}
      />
      <CountSheet
        visible={countOpen}
        operatorId={operatorId}
        onClose={() => {
          setCountOpen(false);
        }}
      />
      <QuoteSheet
        visible={quoteOpen}
        orders={controller.orders}
        onLoad={(q) =>
          model === undefined
            ? Promise.resolve<QuoteLoad>({ type: "not_ready" })
            : model.loadQuote(q).then((r) => {
                if (r.type === "loaded") say("Quote loaded at quoted prices.", "success");
                return r;
              })
        }
        onClose={() => {
          setQuoteOpen(false);
        }}
      />

      <CustomerSheet
        visible={customerOpen}
        customers={controller.customers}
        attachedLabel={info?.name}
        onAttach={(c: RecentCustomer) => {
          model?.setCustomer(c.id);
          controller.customers.remember(c).catch(reportError);
          setCustomerOpen(false);
          say(`${c.displayName} attached.`, "success");
        }}
        onDetach={() => {
          model?.setCustomer(null);
          say("Customer detached.", "info");
        }}
        onClose={() => {
          setCustomerOpen(false);
        }}
      />

      {desktop === undefined ? null : (
        <DevicesSheet
          visible={devicesOpen}
          bridge={desktop}
          onClose={() => {
            setDevicesOpen(false);
          }}
        />
      )}

      <OperationsSheet
        visible={opsOpen}
        onClose={() => {
          setOpsOpen(false);
        }}
        port={port}
        currency={sell.currency ?? "USD"}
        locale={locale}
        printReport={
          devices.printer === undefined
            ? undefined
            : async (closed) => {
                const printer = devices.printer;
                const deps = controller.sellDeps();
                if (printer === undefined || deps === undefined) return;
                const layout = await loadReceiptTemplate(deps.db, deps.branchId);
                const doc = zReportDoc(closed, {
                  currency: sell.currency ?? "USD",
                  locale,
                  store:
                    device?.name === undefined || device.name === "" ? "Z-report" : device.name,
                  at: new Date().toISOString(),
                });
                await printer.write(encodeEscPos(doc, { width: layout.width }));
              }
        }
      />

      <OverrideSheet
        visible={override !== undefined}
        title={override?.kind === "remove" ? "Remove item" : "Reduce quantity"}
        request={
          override === undefined
            ? undefined
            : {
                permission: "sales:edit_line",
                requesterId: operatorId,
                subjectId: override.lineId,
                reason: "",
              }
        }
        port={port}
        newId={uuidv7}
        now={Date.now}
        onApproved={(approval) => {
          if (override !== undefined) model?.applyApproved(override, approval);
          setOverride(undefined);
        }}
        onCancel={() => {
          setOverride(undefined);
        }}
      />
    </View>
  );
}
