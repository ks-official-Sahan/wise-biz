"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Alert, Button, Dialog, Row, SelectField, TextField } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import {
  buildOrder,
  CHANNEL_LABEL,
  KIND_LABEL,
  METHOD_LABEL,
  ordersKeys,
  orderErrorText,
  settleKey,
} from "@/lib/orders.ts";
import { newId, usePriceLists } from "@/lib/pricing.ts";
import { useAttemptKey } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import { CustomerPicker, DeliveryAddressField } from "./customer-fields.tsx";
import s from "./orders.module.css";
import { LinesEditor, PlaceFields, usePlaces } from "./shared.tsx";

import type { PickedCustomer } from "./customer-fields.tsx";
import type { Hit } from "@/components/variant-picker.tsx";
import type { Channel, Fulfilment, Order, OrderForm, OrderKind, PayMethod } from "@/lib/orders.ts";
import type { SubmitEvent } from "react";

const EMPTY: OrderForm = {
  channel: "counter",
  kind: "standard",
  fulfilment: "pickup",
  branchId: "",
  locationId: "",
  customerId: "",
  deliveryAddressId: "",
  priceListId: "",
  notes: "",
  lines: [],
  depositAmount: "",
  depositMethod: "cash",
  depositReference: "",
  instalments: "3",
};

const CHANNELS = Object.entries(CHANNEL_LABEL) as [Channel, string][];
const METHODS = Object.entries(METHOD_LABEL) as [PayMethod, string][];

/** New order at the counter, by phone or for the storefront. A layaway takes a deposit and holds stock. */
export function NewOrderDialog({ onClose }: { readonly onClose: () => void }) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const router = useRouter();
  const keyFor = useAttemptKey();
  const [form, setForm] = useState<OrderForm>(EMPTY);
  const [customer, setCustomer] = useState<PickedCustomer | null>(null);
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const place = usePlaces(t, { branchId: form.branchId, locationId: form.locationId });
  const lists = (usePriceLists(t).data ?? []).filter((l) => !l.archived);
  const priceListId = lists.some((l) => l.id === form.priceListId)
    ? form.priceListId
    : (lists[0]?.id ?? "");
  const currency = lists.find((l) => l.id === priceListId)?.currency ?? "";
  const layaway = form.kind === "layaway";

  const patch = (p: Partial<OrderForm>) => {
    setForm((f) => ({ ...f, ...p }));
  };
  const patchLine = (key: string, qty: string) => {
    setForm((f) => ({ ...f, lines: f.lines.map((l) => (l.key === key ? { ...l, qty } : l)) }));
  };
  const addLine = (h: Hit) => {
    setTitles((cur) => new Map(cur).set(h.variantId, h.title));
    setForm((f) => ({
      ...f,
      lines: [...f.lines, { key: newId(), variantId: h.variantId, qty: "" }],
    }));
  };

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (busy) return;
    const built = buildOrder(
      { ...form, branchId: place.branchId, locationId: place.locationId, priceListId },
      currency,
    );
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors(new Map());
    setBusy(true);
    setError(null);
    try {
      const created = await api<Order>("POST", "/v1/orders/orders", {
        body: built.body,
        idempotencyKey: keyFor(JSON.stringify(built.body)),
      });
      await qc.invalidateQueries({ queryKey: ordersKeys.all(t) });
      onClose();
      router.push(`/orders/${created.id}`);
    } catch (err) {
      settleKey(keyFor, err);
      setError(orderErrorText(err, "Could not create the order. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open title="New order" onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          void submit(e);
        }}
      >
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
        <div className={s.grid}>
          <SelectField
            label="Channel"
            value={form.channel}
            options={CHANNELS.map(([value, label]) => ({ value, label }))}
            onChange={(e) => {
              patch({ channel: e.target.value as Channel });
            }}
          />
          <SelectField
            label="Kind"
            value={form.kind}
            help="A layaway takes a customer, a deposit and instalments."
            options={Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))}
            onChange={(e) => {
              patch({ kind: e.target.value as OrderKind });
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
              patch({ fulfilment: e.target.value as Fulfilment });
            }}
          />
        </div>
        <PlaceFields
          place={place}
          errors={errors}
          onBranch={(branchId) => {
            patch({ branchId, locationId: "" });
          }}
          onLocation={(locationId) => {
            patch({ locationId });
          }}
        />
        <SelectField
          label="Price list"
          value={priceListId}
          error={errors.get("priceListId")}
          options={[
            { value: "", label: lists.length === 0 ? "No price lists yet" : "Pick a price list" },
            ...lists.map((l) => ({ value: l.id, label: `${l.name} (${l.currency})` })),
          ]}
          onChange={(e) => {
            patch({ priceListId: e.target.value });
          }}
        />
        <CustomerPicker
          t={t}
          value={customer}
          help="Leave blank for a walk-in sale."
          error={errors.get("customerId")}
          onChange={(c) => {
            setCustomer(c);
            // A new customer means the old one's address no longer applies.
            patch({ customerId: c?.id ?? "", deliveryAddressId: "" });
          }}
        />
        {form.fulfilment === "delivery" ? (
          customer === null ? (
            <Alert tone={errors.has("deliveryAddressId") ? "danger" : "info"}>
              Choose a customer to deliver to.
            </Alert>
          ) : (
            <DeliveryAddressField
              t={t}
              customerId={customer.id}
              value={form.deliveryAddressId}
              error={errors.get("deliveryAddressId")}
              onChange={(deliveryAddressId) => {
                patch({ deliveryAddressId });
              }}
            />
          )
        ) : null}
        <TextField
          label="Notes (optional)"
          value={form.notes}
          error={errors.get("notes")}
          onChange={(e) => {
            patch({ notes: e.target.value });
          }}
        />
        <LinesEditor
          lines={form.lines}
          titles={titles}
          errors={errors}
          onPick={addLine}
          onQty={patchLine}
          onRemove={(key) => {
            setForm((f) => ({ ...f, lines: f.lines.filter((x) => x.key !== key) }));
          }}
        />
        {layaway ? (
          <fieldset className={s.line}>
            <legend>Deposit</legend>
            <TextField
              label={currency === "" ? "Deposit" : `Deposit (${currency})`}
              inputMode="decimal"
              value={form.depositAmount}
              error={errors.get("depositAmount")}
              onChange={(e) => {
                patch({ depositAmount: e.target.value });
              }}
            />
            <SelectField
              label="Deposit method"
              value={form.depositMethod}
              options={METHODS.map(([value, label]) => ({ value, label }))}
              onChange={(e) => {
                patch({ depositMethod: e.target.value as PayMethod });
              }}
            />
            <TextField
              label="Deposit reference (optional)"
              value={form.depositReference}
              error={errors.get("depositReference")}
              onChange={(e) => {
                patch({ depositReference: e.target.value });
              }}
            />
            <TextField
              label="Instalments"
              inputMode="numeric"
              value={form.instalments}
              error={errors.get("instalments")}
              onChange={(e) => {
                patch({ instalments: e.target.value });
              }}
            />
          </fieldset>
        ) : null}
        <Row spread>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" busy={busy} disabled={form.lines.length === 0}>
            Create order
          </Button>
        </Row>
      </form>
    </Dialog>
  );
}
