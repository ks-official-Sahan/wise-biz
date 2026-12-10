"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useMemo, useState } from "react";

import { ConfirmAction } from "@/components/confirm-action.tsx";
import {
  Badge,
  Button,
  cx,
  Empty,
  ErrorState,
  LinkButton,
  Row,
  SkeletonRows,
  Stack,
  styles,
} from "@/components/ui.tsx";
import { isNotFound } from "@/lib/api.ts";
import {
  QUOTE_STATUS_LABEL,
  postOrderAction,
  quoteActionsFor,
  quotePdfUrl,
  ordersKeys,
  useQuote,
} from "@/lib/orders.ts";
import { useHeldPermissions } from "@/lib/permissions.ts";
import { formatPrice, useVariantNames } from "@/lib/pricing.ts";
import { useReturnFocus } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import { MessageHistory } from "../../message-history.tsx";
import s from "../../orders.module.css";

import { ConvertQuoteDialog } from "./convert-dialog.tsx";

import type { MouseEvent } from "react";

type QuoteDialog = "send" | "accept" | "cancel" | "convert";

export default function QuotePage() {
  const { id } = useParams<{ id: string }>();
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const quote = useQuote(t, id);
  const held = useHeldPermissions(t);
  const x = quote.data;
  const names = useVariantNames(t, [...new Set(x?.lines.map((l) => l.variantId) ?? [])]);
  const titles = useMemo(
    () =>
      new Map(
        [...names].map(([variantId, v]) => [variantId, `${v.productName} · ${v.name}`] as const),
      ),
    [names],
  );
  const focus = useReturnFocus();
  const [dialog, setDialog] = useState<QuoteDialog | null>(null);

  if (quote.isPending || x === undefined) return <SkeletonRows label="Loading quote" />;
  if (quote.isError)
    return isNotFound(quote.error) ? (
      <Empty title="Quote not found">It may have been removed, or your role cannot see it.</Empty>
    ) : (
      <ErrorState
        error={quote.error}
        onRetry={() => {
          void quote.refetch();
        }}
      />
    );

  const actions = quoteActionsFor(x, held.data);
  const m = (minor: number) => formatPrice(minor, x.currency);
  const quotePath = `/v1/orders/quotes/${encodeURIComponent(x.id)}` as const;
  const open = (kind: QuoteDialog, e: MouseEvent<HTMLButtonElement>) => {
    focus.remember(e.currentTarget);
    setDialog(kind);
  };
  const close = () => {
    setDialog(null);
    focus.restore();
  };
  /** Each move is one POST; the refusal's own sentence (a status clash, for one) goes to the dialog. */
  const move = (path: string, key: string, fallback: string) =>
    postOrderAction(`${quotePath}${path}`, {}, key, fallback).then(() =>
      qc.invalidateQueries({ queryKey: ordersKeys.all(t) }),
    );

  return (
    <Stack>
      <Row spread>
        <div>
          <h1>{x.quoteRef}</h1>
          <p className={styles.muted}>{`Valid until ${x.validUntil}`}</p>
        </div>
        <div className={s.actions}>
          <LinkButton variant="secondary" href="/orders">
            All orders
          </LinkButton>
          <a
            className={cx(styles.button, styles.secondary)}
            href={quotePdfUrl(x.id)}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open PDF (opens in a new tab)
          </a>
          {actions.cancel ? (
            <Button
              variant="secondary"
              onClick={(e) => {
                open("cancel", e);
              }}
            >
              Cancel quote
            </Button>
          ) : null}
          {actions.accept ? (
            <Button
              variant="secondary"
              onClick={(e) => {
                open("accept", e);
              }}
            >
              Mark accepted
            </Button>
          ) : null}
          {actions.send ? (
            <Button
              onClick={(e) => {
                open("send", e);
              }}
            >
              Send quote
            </Button>
          ) : null}
          {actions.convert ? (
            <Button
              onClick={(e) => {
                open("convert", e);
              }}
            >
              Convert to order
            </Button>
          ) : null}
        </div>
      </Row>

      <p>
        <Badge tone={x.status === "draft" ? "neutral" : "accent"}>
          {QUOTE_STATUS_LABEL[x.status]}
        </Badge>
        {x.convertedOrderId === null ? null : (
          <>
            {" "}
            <LinkButton variant="ghost" href={`/orders/${x.convertedOrderId}`}>
              View order
            </LinkButton>
          </>
        )}
      </p>

      <dl className={s.facts}>
        <dt>Total</dt>
        <dd className={s.total}>{m(x.totalMinor)}</dd>
        <dt>Valid until</dt>
        <dd>{x.validUntil}</dd>
        <dt>Currency</dt>
        <dd>{x.currency}</dd>
        <dt>Created</dt>
        <dd>{new Date(x.createdAt).toLocaleDateString()}</dd>
      </dl>
      {x.notes === "" ? null : <p>{x.notes}</p>}

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="sr-only">Lines of {x.quoteRef}</caption>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className={s.num}>
                Qty
              </th>
              <th scope="col" className={s.num}>
                Unit price
              </th>
              <th scope="col" className={s.num}>
                Discount
              </th>
              <th scope="col" className={s.num}>
                Tax
              </th>
              <th scope="col" className={s.num}>
                Line total
              </th>
            </tr>
          </thead>
          <tbody>
            {x.lines.map((l) => (
              <tr key={l.line}>
                <th scope="row">{titles.get(l.variantId) ?? "…"}</th>
                <td className={s.num}>{l.qty}</td>
                <td className={s.num}>{m(l.unitPriceMinor)}</td>
                <td className={s.num}>{m(l.discountMinor)}</td>
                <td className={s.num}>{m(l.taxMinor)}</td>
                <td className={s.num}>{m(l.totalMinor)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <MessageHistory t={t} doc="quote" id={x.id} docRef={x.quoteRef} />

      {dialog === "send" ? (
        <ConfirmAction
          title={`Send ${x.quoteRef}?`}
          confirmLabel="Send quote"
          onClose={close}
          run={(key) => move("/send", key, "Could not send the quote.")}
        >
          <p>Once sent, the quote cannot be edited. Its prices stay as they are.</p>
        </ConfirmAction>
      ) : null}
      {dialog === "accept" ? (
        <ConfirmAction
          title={`Mark ${x.quoteRef} accepted?`}
          confirmLabel="Mark accepted"
          onClose={close}
          run={(key) => move("/accept", key, "Could not mark the quote accepted.")}
        >
          <p>Record that the customer accepted this quote.</p>
        </ConfirmAction>
      ) : null}
      {dialog === "cancel" ? (
        <ConfirmAction
          title={`Cancel ${x.quoteRef}?`}
          confirmLabel="Cancel quote"
          danger
          onClose={close}
          run={(key) => move("/cancel", key, "Could not cancel the quote.")}
        >
          <p>A cancelled quote cannot be turned into an order.</p>
        </ConfirmAction>
      ) : null}
      {dialog === "convert" ? <ConvertQuoteDialog quoteId={x.id} onClose={close} /> : null}
    </Stack>
  );
}
