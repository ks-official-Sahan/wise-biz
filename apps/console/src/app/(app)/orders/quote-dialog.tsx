"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Alert, Button, Dialog, Row, SelectField, TextField } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { buildQuote, orderErrorText, ordersKeys, settleKey } from "@/lib/orders.ts";
import { newId, usePriceLists } from "@/lib/pricing.ts";
import { useAttemptKey } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import { CustomerPicker } from "./customer-fields.tsx";
import s from "./orders.module.css";
import { LinesEditor, PlaceFields, usePlaces } from "./shared.tsx";

import type { PickedCustomer } from "./customer-fields.tsx";
import type { Hit } from "@/components/variant-picker.tsx";
import type { Quote, QuoteForm } from "@/lib/orders.ts";
import type { SubmitEvent } from "react";

const EMPTY: QuoteForm = {
  branchId: "",
  locationId: "",
  customerId: "",
  priceListId: "",
  validUntil: "",
  notes: "",
  lines: [],
};

/** New quote. Prices freeze when it is saved; it can be sent, accepted and then turned into an order. */
export function NewQuoteDialog({ onClose }: { readonly onClose: () => void }) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const router = useRouter();
  const keyFor = useAttemptKey();
  const [form, setForm] = useState<QuoteForm>(EMPTY);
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

  const patch = (p: Partial<QuoteForm>) => {
    setForm((f) => ({ ...f, ...p }));
  };

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (busy) return;
    const built = buildQuote({
      ...form,
      branchId: place.branchId,
      locationId: place.locationId,
      priceListId,
    });
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors(new Map());
    setBusy(true);
    setError(null);
    try {
      const created = await api<Quote>("POST", "/v1/orders/quotes", {
        body: built.body,
        idempotencyKey: keyFor(JSON.stringify(built.body)),
      });
      await qc.invalidateQueries({ queryKey: ordersKeys.all(t) });
      onClose();
      router.push(`/orders/quotes/${created.id}`);
    } catch (err) {
      settleKey(keyFor, err);
      setError(orderErrorText(err, "Could not create the quote. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open title="New quote" onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          void submit(e);
        }}
      >
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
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
          help="Leave blank for a quote without a customer."
          error={errors.get("customerId")}
          onChange={(c) => {
            setCustomer(c);
            patch({ customerId: c?.id ?? "" });
          }}
        />
        <TextField
          label="Valid until (optional)"
          type="date"
          help="Blank uses the business's default validity."
          value={form.validUntil}
          error={errors.get("validUntil")}
          onChange={(e) => {
            patch({ validUntil: e.target.value });
          }}
        />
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
          onPick={(h: Hit) => {
            setTitles((cur) => new Map(cur).set(h.variantId, h.title));
            setForm((f) => ({
              ...f,
              lines: [...f.lines, { key: newId(), variantId: h.variantId, qty: "" }],
            }));
          }}
          onQty={(key, qty) => {
            setForm((f) => ({
              ...f,
              lines: f.lines.map((l) => (l.key === key ? { ...l, qty } : l)),
            }));
          }}
          onRemove={(key) => {
            setForm((f) => ({ ...f, lines: f.lines.filter((x) => x.key !== key) }));
          }}
        />
        <Row spread>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" busy={busy} disabled={form.lines.length === 0}>
            Create quote
          </Button>
        </Row>
      </form>
    </Dialog>
  );
}
