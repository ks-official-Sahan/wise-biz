"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { Alert, Button, Dialog, Row, TextField, styles } from "@/components/ui.tsx";
import { VariantPicker } from "@/components/variant-picker.tsx";
import { api } from "@/lib/api.ts";
import { formatPrice, newId, useVariantNames } from "@/lib/pricing.ts";
import {
  actionErrorText,
  buildPrices,
  localToday,
  procurementKeys,
  useAttemptKey,
  useSupplierPrices,
} from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./procurement.module.css";

import type { Hit } from "@/components/variant-picker.tsx";
import type { PriceRow, Supplier } from "@/lib/procurement.ts";
import type { SubmitEvent } from "react";

/**
 * A supplier's price list. A new price for a product starts on its date and replaces the older one from then; past
 * prices stay as history (the API keeps them, there is no delete). Prices are in the supplier's currency.
 */
export function SupplierPricesDialog({
  supplier,
  onClose,
}: {
  readonly supplier: Supplier;
  readonly onClose: () => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const keyFor = useAttemptKey();
  const prices = useSupplierPrices(t, supplier.id);
  const items = useMemo(() => prices.data?.pages.flatMap((p) => p.items) ?? [], [prices.data]);
  const names = useVariantNames(t, [...new Set(items.map((p) => p.variantId))]);
  const [picked, setPicked] = useState<ReadonlyMap<string, string>>(new Map());
  const [rows, setRows] = useState<readonly PriceRow[]>([]);
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const title = (variantId: string): string => {
    const v = names.get(variantId);
    return v === undefined ? (picked.get(variantId) ?? "…") : `${v.productName} · ${v.name}`;
  };
  const patchRow = (key: string, p: Partial<PriceRow>) => {
    setRows((cur) => cur.map((r) => (r.key === key ? { ...r, ...p } : r)));
  };
  const addRow = (h: Hit) => {
    setSaved(false);
    setPicked((cur) => new Map(cur).set(h.variantId, h.title));
    setRows((cur) => [
      ...cur,
      { key: newId(), variantId: h.variantId, cost: "", minOrderQty: "1", validFrom: localToday() },
    ]);
  };

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (busy) return;
    const built = buildPrices(rows, supplier.currency);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors(new Map());
    setBusy(true);
    setError(null);
    try {
      await api("PUT", `/v1/procurement/suppliers/${encodeURIComponent(supplier.id)}/prices`, {
        body: built.body,
        idempotencyKey: keyFor(JSON.stringify(built.body)),
      });
      keyFor.done();
      setRows([]);
      setSaved(true);
      await qc.invalidateQueries({ queryKey: procurementKeys.all(t) });
    } catch (err) {
      setError(actionErrorText(err, "Could not save the prices. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open title={`Prices from ${supplier.name}`} onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          void submit(e);
        }}
      >
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
        {saved ? <Alert tone="success">Prices saved.</Alert> : null}
        {prices.isPending ? <p>Loading prices…</p> : null}
        {prices.isError ? <Alert tone="danger">Could not load the prices.</Alert> : null}
        {prices.isSuccess && items.length === 0 ? (
          <p>No prices yet. Add a product below to record what this supplier charges.</p>
        ) : null}
        {items.length > 0 ? (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <caption className="sr-only">{`Prices from ${supplier.name}`}</caption>
              <thead>
                <tr>
                  <th scope="col">Product</th>
                  <th scope="col" className={s.num}>
                    Unit cost
                  </th>
                  <th scope="col" className={s.num}>
                    Minimum order
                  </th>
                  <th scope="col">From</th>
                </tr>
              </thead>
              <tbody>
                {items.map((p) => (
                  <tr key={p.id}>
                    <th scope="row">{title(p.variantId)}</th>
                    <td className={s.num}>{formatPrice(p.unitCostMinor, p.currency)}</td>
                    <td className={s.num}>{p.minOrderQty}</td>
                    <td>{p.validFrom}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {prices.hasNextPage ? (
          <Button
            variant="secondary"
            busy={prices.isFetchingNextPage}
            onClick={() => {
              void prices.fetchNextPage();
            }}
          >
            Load more
          </Button>
        ) : null}

        <VariantPicker label="Add or change a price" onPick={addRow} />
        {rows.map((r) => {
          const name = title(r.variantId);
          return (
            <fieldset key={r.key} className={s.line}>
              <legend>{name}</legend>
              <TextField
                label={`Unit cost (${supplier.currency})`}
                inputMode="decimal"
                value={r.cost}
                error={errors.get(`${r.key}.cost`)}
                onChange={(e) => {
                  patchRow(r.key, { cost: e.target.value });
                }}
              />
              <TextField
                label="Minimum order"
                inputMode="decimal"
                value={r.minOrderQty}
                error={errors.get(`${r.key}.minOrderQty`)}
                onChange={(e) => {
                  patchRow(r.key, { minOrderQty: e.target.value });
                }}
              />
              <TextField
                label="Starts on"
                type="date"
                value={r.validFrom}
                error={errors.get(`${r.key}.validFrom`)}
                onChange={(e) => {
                  patchRow(r.key, { validFrom: e.target.value });
                }}
              />
              <div className={s.lineActions}>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setRows((cur) => cur.filter((x) => x.key !== r.key));
                  }}
                >
                  {`Remove ${name}`}
                </Button>
              </div>
            </fieldset>
          );
        })}
        <Row spread>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Close
          </Button>
          <Button type="submit" busy={busy} disabled={rows.length === 0}>
            Save prices
          </Button>
        </Row>
      </form>
    </Dialog>
  );
}
