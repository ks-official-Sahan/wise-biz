"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Alert, Button, Dialog, Row, SelectField, TextField } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import {
  buildPayment,
  METHOD_LABEL,
  orderErrorText,
  ordersKeys,
  owedMinor,
  PAY_KIND_LABEL,
  settleKey,
} from "@/lib/orders.ts";
import { formatPrice, priceText } from "@/lib/pricing.ts";
import { useAttemptKey } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../orders.module.css";

import type { Order, PayKind, PayMethod, PaymentForm } from "@/lib/orders.ts";
import type { SubmitEvent } from "react";

const KINDS: readonly PayKind[] = ["deposit", "installment", "balance"];
const METHODS = Object.entries(METHOD_LABEL) as [PayMethod, string][];

/** Record money received against an order. The amount is prefilled with what is still owed and can never exceed it. */
export function PaymentDialog({
  order,
  onClose,
}: {
  readonly order: Order;
  readonly onClose: () => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const keyFor = useAttemptKey();
  const owed = owedMinor(order);
  const [form, setForm] = useState<PaymentForm>({
    kind: order.kind === "layaway" ? "installment" : "balance",
    amount: priceText(owed, order.currency),
    method: "cash",
    reference: "",
  });
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (busy) return;
    const built = buildPayment(form, order.currency, owed);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors(new Map());
    setBusy(true);
    setError(null);
    try {
      await api("POST", `/v1/orders/orders/${encodeURIComponent(order.id)}/payments`, {
        body: built.body,
        idempotencyKey: keyFor(JSON.stringify(built.body)),
      });
      await qc.invalidateQueries({ queryKey: ordersKeys.all(t) });
      onClose();
    } catch (err) {
      settleKey(keyFor, err);
      setError(orderErrorText(err, "Could not record the payment. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open title={`Record payment on ${order.orderRef}`} onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          void submit(e);
        }}
      >
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
        <SelectField
          label="Payment for"
          value={form.kind}
          options={KINDS.map((k) => ({ value: k, label: PAY_KIND_LABEL[k] }))}
          onChange={(e) => {
            setForm((f) => ({ ...f, kind: e.target.value as PayKind }));
          }}
        />
        <TextField
          label={`Amount (${order.currency})`}
          inputMode="decimal"
          help={`Still owed ${formatPrice(owed, order.currency)}`}
          value={form.amount}
          error={errors.get("amount")}
          onChange={(e) => {
            setForm((f) => ({ ...f, amount: e.target.value }));
          }}
        />
        <SelectField
          label="Method"
          value={form.method}
          options={METHODS.map(([value, label]) => ({ value, label }))}
          onChange={(e) => {
            setForm((f) => ({ ...f, method: e.target.value as PayMethod }));
          }}
        />
        <TextField
          label="Reference (optional)"
          help="Card approval, transfer reference or receipt note."
          value={form.reference}
          error={errors.get("reference")}
          onChange={(e) => {
            setForm((f) => ({ ...f, reference: e.target.value }));
          }}
        />
        <Row spread>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" busy={busy}>
            Record payment
          </Button>
        </Row>
      </form>
    </Dialog>
  );
}
