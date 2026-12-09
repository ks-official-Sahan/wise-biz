"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Alert, Button, Dialog, Row, SelectField, TextField } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import {
  buildConvert,
  CHANNEL_LABEL,
  orderErrorText,
  ordersKeys,
  settleKey,
} from "@/lib/orders.ts";
import { useAttemptKey } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../../orders.module.css";

import type { Channel, ConvertForm, Fulfilment, Order } from "@/lib/orders.ts";
import type { SubmitEvent } from "react";

const CHANNELS = Object.entries(CHANNEL_LABEL) as [Channel, string][];

/** Turns a sent or accepted quote into an order at its frozen prices, then opens the order. */
export function ConvertQuoteDialog({
  quoteId,
  onClose,
}: {
  readonly quoteId: string;
  readonly onClose: () => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const router = useRouter();
  const keyFor = useAttemptKey();
  const [form, setForm] = useState<ConvertForm>({
    channel: "counter",
    fulfilment: "pickup",
    deliveryAddressId: "",
  });
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (busy) return;
    const built = buildConvert(form);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors(new Map());
    setBusy(true);
    setError(null);
    try {
      const order = await api<Order>(
        "POST",
        `/v1/orders/quotes/${encodeURIComponent(quoteId)}/convert`,
        {
          body: built.body,
          idempotencyKey: keyFor(JSON.stringify(built.body)),
        },
      );
      await qc.invalidateQueries({ queryKey: ordersKeys.all(t) });
      onClose();
      router.push(`/orders/${order.id}`);
    } catch (err) {
      settleKey(keyFor, err);
      setError(orderErrorText(err, "Could not turn this quote into an order. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open title="Convert to order" onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          void submit(e);
        }}
      >
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
        <p>The order keeps the quote's frozen prices.</p>
        <SelectField
          label="Channel"
          value={form.channel}
          options={CHANNELS.map(([value, label]) => ({ value, label }))}
          onChange={(e) => {
            setForm((f) => ({ ...f, channel: e.target.value as Channel }));
          }}
        />
        <SelectField
          label="Fulfilment"
          value={form.fulfilment}
          options={[
            { value: "pickup", label: "Pickup" },
            { value: "delivery", label: "Delivery" },
          ]}
          onChange={(e) => {
            setForm((f) => ({ ...f, fulfilment: e.target.value as Fulfilment }));
          }}
        />
        {form.fulfilment === "delivery" ? (
          <TextField
            label="Delivery address ID"
            value={form.deliveryAddressId}
            error={errors.get("deliveryAddressId")}
            onChange={(e) => {
              setForm((f) => ({ ...f, deliveryAddressId: e.target.value }));
            }}
          />
        ) : null}
        <Row spread>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" busy={busy}>
            Create order
          </Button>
        </Row>
      </form>
    </Dialog>
  );
}
