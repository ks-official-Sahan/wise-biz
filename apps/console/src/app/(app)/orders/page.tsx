"use client";

import Link from "next/link";
import { useMemo, useState } from "react";

import {
  Badge,
  Button,
  Empty,
  ErrorState,
  Row,
  SelectField,
  SkeletonRows,
  Stack,
  styles,
} from "@/components/ui.tsx";
import { isNotFound } from "@/lib/api.ts";
import {
  CHANNEL_LABEL,
  KIND_LABEL,
  ORDER_STATUS_LABEL,
  QUOTE_STATUS_LABEL,
  useOrders,
  useQuotes,
  type OrderStatus,
  type QuoteStatus,
} from "@/lib/orders.ts";
import { mayShow, useHeldPermissions } from "@/lib/permissions.ts";
import { formatPrice } from "@/lib/pricing.ts";
import { useReturnFocus } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import { NewOrderDialog } from "./order-dialog.tsx";
import s from "./orders.module.css";
import { NewQuoteDialog } from "./quote-dialog.tsx";

const TABS = [
  { id: "orders", label: "Orders" },
  { id: "quotes", label: "Quotes" },
] as const;
type TabId = (typeof TABS)[number]["id"];

const ORDER_STATUSES: readonly OrderStatus[] = [
  "pending",
  "confirmed",
  "picking",
  "packed",
  "ready",
  "completed",
  "cancelled",
];
const QUOTE_STATUSES: readonly QuoteStatus[] = [
  "draft",
  "sent",
  "accepted",
  "expired",
  "cancelled",
  "converted",
];

export default function OrdersPage() {
  const [tab, setTab] = useState<TabId>("orders");
  return (
    <Stack>
      <h1>Orders</h1>
      <div className={s.tabs} role="tablist" aria-label="Order views">
        {TABS.map((x, i) => (
          <button
            key={x.id}
            id={`orders-tab-${x.id}`}
            type="button"
            role="tab"
            className={s.tab}
            aria-selected={tab === x.id}
            aria-controls="orders-panel"
            tabIndex={tab === x.id ? 0 : -1}
            onClick={() => {
              setTab(x.id);
            }}
            onKeyDown={(e) => {
              const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
              if (step === 0) return;
              const next = TABS[(i + step + TABS.length) % TABS.length];
              if (next === undefined) return;
              setTab(next.id);
              document.getElementById(`orders-tab-${next.id}`)?.focus();
            }}
          >
            {x.label}
          </button>
        ))}
      </div>
      <div id="orders-panel" role="tabpanel" aria-labelledby={`orders-tab-${tab}`}>
        {tab === "orders" ? <OrdersPanel /> : <QuotesPanel />}
      </div>
    </Stack>
  );
}

/** A forbidden read answers 404 (the API hides what a role may not see), so it reads as "not available". */
function ListError({ error, onRetry }: { readonly error: unknown; readonly onRetry: () => void }) {
  if (isNotFound(error))
    return (
      <Empty title="Orders are not open to your role">Ask an owner to grant order access.</Empty>
    );
  return <ErrorState error={error} onRetry={onRetry} />;
}

function OrdersPanel() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const [status, setStatus] = useState<OrderStatus | "">("");
  const [creating, setCreating] = useState(false);
  const focus = useReturnFocus();
  const held = useHeldPermissions(t);
  const orders = useOrders(t, status);
  const rows = useMemo(() => orders.data?.pages.flatMap((p) => p.items) ?? [], [orders.data]);
  const canWrite = mayShow(held.data, "orders:write");

  return (
    <Stack>
      <Row spread>
        <div className={s.grid}>
          <SelectField
            label="Status"
            value={status}
            options={[
              { value: "", label: "All orders" },
              ...ORDER_STATUSES.map((x) => ({ value: x, label: ORDER_STATUS_LABEL[x] })),
            ]}
            onChange={(e) => {
              setStatus(e.target.value as OrderStatus | "");
            }}
          />
        </div>
        {canWrite ? (
          <Button
            onClick={(e) => {
              focus.remember(e.currentTarget);
              setCreating(true);
            }}
          >
            New order
          </Button>
        ) : null}
      </Row>

      {orders.isPending ? <SkeletonRows label="Loading orders" /> : null}
      {orders.isError ? (
        <ListError
          error={orders.error}
          onRetry={() => {
            void orders.refetch();
          }}
        />
      ) : null}
      {orders.isSuccess && rows.length === 0 ? (
        <Empty title="No orders yet">
          Orders from the counter, phone and storefront appear here.
        </Empty>
      ) : null}
      {rows.length > 0 ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">Orders, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Channel</th>
                <th scope="col">Kind</th>
                <th scope="col">Status</th>
                <th scope="col" className={s.num}>
                  Total
                </th>
                <th scope="col" className={s.num}>
                  Paid
                </th>
                <th scope="col">Created</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((o) => (
                <tr key={o.id}>
                  <th scope="row">
                    <Link href={`/orders/${o.id}`}>{o.orderRef}</Link>
                  </th>
                  <td>{CHANNEL_LABEL[o.channel]}</td>
                  <td>{KIND_LABEL[o.kind]}</td>
                  <td>
                    <Badge tone={o.status === "cancelled" ? "neutral" : "accent"}>
                      {ORDER_STATUS_LABEL[o.status]}
                    </Badge>
                  </td>
                  <td className={s.num}>{formatPrice(o.totalMinor, o.currency)}</td>
                  <td className={s.num}>{formatPrice(o.paidMinor, o.currency)}</td>
                  <td>{new Date(o.createdAt).toLocaleDateString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {orders.hasNextPage ? (
        <Button
          variant="secondary"
          busy={orders.isFetchingNextPage}
          onClick={() => {
            void orders.fetchNextPage();
          }}
        >
          Load more
        </Button>
      ) : null}

      {creating ? (
        <NewOrderDialog
          onClose={() => {
            setCreating(false);
            focus.restore();
          }}
        />
      ) : null}
    </Stack>
  );
}

function QuotesPanel() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const [status, setStatus] = useState<QuoteStatus | "">("");
  const [creating, setCreating] = useState(false);
  const focus = useReturnFocus();
  const held = useHeldPermissions(t);
  const quotes = useQuotes(t, status);
  const rows = useMemo(() => quotes.data?.pages.flatMap((p) => p.items) ?? [], [quotes.data]);
  const canWrite = mayShow(held.data, "orders:write");

  return (
    <Stack>
      <Row spread>
        <div className={s.grid}>
          <SelectField
            label="Status"
            value={status}
            options={[
              { value: "", label: "All quotes" },
              ...QUOTE_STATUSES.map((x) => ({ value: x, label: QUOTE_STATUS_LABEL[x] })),
            ]}
            onChange={(e) => {
              setStatus(e.target.value as QuoteStatus | "");
            }}
          />
        </div>
        {canWrite ? (
          <Button
            onClick={(e) => {
              focus.remember(e.currentTarget);
              setCreating(true);
            }}
          >
            New quote
          </Button>
        ) : null}
      </Row>

      {quotes.isPending ? <SkeletonRows label="Loading quotes" /> : null}
      {quotes.isError ? (
        <ListError
          error={quotes.error}
          onRetry={() => {
            void quotes.refetch();
          }}
        />
      ) : null}
      {quotes.isSuccess && rows.length === 0 ? (
        <Empty title="No quotes yet">A quote freezes prices for a customer until it expires.</Empty>
      ) : null}
      {rows.length > 0 ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">Quotes, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Quote</th>
                <th scope="col">Status</th>
                <th scope="col" className={s.num}>
                  Total
                </th>
                <th scope="col">Valid until</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((q) => (
                <tr key={q.id}>
                  <th scope="row">
                    <Link href={`/orders/quotes/${q.id}`}>{q.quoteRef}</Link>
                  </th>
                  <td>
                    <Badge tone={q.status === "draft" ? "neutral" : "accent"}>
                      {QUOTE_STATUS_LABEL[q.status]}
                    </Badge>
                  </td>
                  <td className={s.num}>{formatPrice(q.totalMinor, q.currency)}</td>
                  <td>{q.validUntil}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {quotes.hasNextPage ? (
        <Button
          variant="secondary"
          busy={quotes.isFetchingNextPage}
          onClick={() => {
            void quotes.fetchNextPage();
          }}
        >
          Load more
        </Button>
      ) : null}

      {creating ? (
        <NewQuoteDialog
          onClose={() => {
            setCreating(false);
            focus.restore();
          }}
        />
      ) : null}
    </Stack>
  );
}
