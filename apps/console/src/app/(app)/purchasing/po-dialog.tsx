"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";

import { Alert, Button, Dialog, Row, SelectField, TextField } from "@/components/ui.tsx";
import { VariantPicker } from "@/components/variant-picker.tsx";
import { api } from "@/lib/api.ts";
import { newId, priceText } from "@/lib/pricing.ts";
import {
  actionErrorText,
  buildPo,
  currentPrice,
  localToday,
  poForm,
  pricesPath,
  procurementKeys,
  useAttemptKey,
  useSupplierNames,
} from "@/lib/procurement.ts";
import { useBranches, useLocations } from "@/lib/queries.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./procurement.module.css";

import type { Hit } from "@/components/variant-picker.tsx";
import type { DraftLine, PoForm, PurchaseOrder, SupplierPrice } from "@/lib/procurement.ts";
import type { SubmitEvent } from "react";

const EMPTY: PoForm = {
  supplierId: "",
  branchId: "",
  locationId: "",
  expectedOn: "",
  notes: "",
  lines: [],
};

/**
 * New draft purchase order, or an edit of a draft when `po` is given. Unit costs are in the supplier's currency.
 * Creating opens the draft. An edit replaces the lines, expected date and notes; supplier and location stay.
 */
export function PoDialog({
  po,
  titles: knownTitles,
  onClose,
}: {
  readonly po?: PurchaseOrder;
  readonly titles?: ReadonlyMap<string, string>;
  readonly onClose: () => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const router = useRouter();
  const keyFor = useAttemptKey();
  const suppliers = useSupplierNames(t);
  const branches = useBranches(t);
  const [form, setForm] = useState<PoForm>(() => (po === undefined ? EMPTY : poForm(po)));
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(knownTitles ?? new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  // Pinned: after a clash the PO reloads behind the dialog, and a retry must not overwrite edits it never showed.
  const [baseVersion] = useState(po?.version);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Costs filled from the supplier's price list and not typed over since, by line key: a new supplier replaces them.
  const [prefilled, setPrefilled] = useState<ReadonlyMap<string, string>>(new Map());
  // A price lookup that lands after a supplier switch must write neither the cost nor its marker.
  const supplierRef = useRef(form.supplierId);

  const activeSuppliers = useMemo(
    () =>
      [...suppliers.values()]
        .filter((x) => x.archivedAt === null || x.id === po?.supplierId)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [suppliers, po?.supplierId],
  );
  const supplier = suppliers.get(form.supplierId);
  const currency = po?.currency ?? supplier?.currency ?? "";
  const activeBranches = (branches.data ?? []).filter(
    (b) => !b.archived || b.branchId === po?.branchId,
  );
  const branchId = form.branchId !== "" ? form.branchId : (activeBranches[0]?.branchId ?? "");
  const locations = useLocations(t, branchId === "" ? null : branchId);
  const activeLocations = (locations.data ?? []).filter(
    (l) => !l.archived || l.locationId === po?.locationId,
  );
  // An edit keeps the draft's location even if it was archived since; the PUT does not change it.
  const locationId =
    po !== undefined
      ? po.locationId
      : activeLocations.some((l) => l.locationId === form.locationId)
        ? form.locationId
        : (activeLocations[0]?.locationId ?? "");

  const patch = (p: Partial<PoForm>) => {
    setForm((f) => ({ ...f, ...p }));
  };
  const patchLine = (key: string, p: Partial<DraftLine>) => {
    setForm((f) => ({ ...f, lines: f.lines.map((l) => (l.key === key ? { ...l, ...p } : l)) }));
  };
  /** Fills empty costs from the supplier's price in force today. A miss or a failed lookup leaves the field empty. */
  const prefill = (supplierId: string, lines: readonly Pick<DraftLine, "key" | "variantId">[]) => {
    const sup = suppliers.get(supplierId);
    if (sup === undefined) return;
    const today = localToday();
    // shortcut: one request per line, reading only the first page of a variant's prices; fine for a hand-built
    // order with short price histories. Batch by variant ids if lines get bulk-added.
    for (const l of lines)
      void qc
        .query({
          queryKey: procurementKeys.prices(t, supplierId, l.variantId),
          queryFn: ({ signal }) =>
            api<{ items: SupplierPrice[] }>("GET", pricesPath(supplierId, l.variantId, null), {
              signal,
            }),
          staleTime: 60_000,
        })
        .then((res) => {
          if (supplierRef.current !== supplierId) return;
          const p = currentPrice(res.items, today);
          if (p?.currency !== sup.currency) return;
          const cost = priceText(p.unitCostMinor, p.currency);
          setForm((f) => ({
            ...f,
            lines: f.lines.map((x) => (x.key === l.key && x.cost === "" ? { ...x, cost } : x)),
          }));
          setPrefilled((cur) => new Map(cur).set(l.key, cost));
        })
        .catch(() => undefined);
  };
  const addLine = (h: Hit) => {
    const line = { key: newId(), variantId: h.variantId, qty: "", cost: "" };
    setTitles((cur) => new Map(cur).set(h.variantId, h.title));
    setForm((f) => ({ ...f, lines: [...f.lines, line] }));
    prefill(form.supplierId, [line]);
  };
  const pickSupplier = (supplierId: string) => {
    // Costs typed by hand stay; costs taken from the old supplier's list are refilled from the new one's.
    const lines = form.lines.map((l) => (prefilled.get(l.key) === l.cost ? { ...l, cost: "" } : l));
    supplierRef.current = supplierId;
    setPrefilled(new Map());
    setForm((f) => ({ ...f, supplierId, lines }));
    prefill(
      supplierId,
      lines.filter((l) => l.cost === ""),
    );
  };

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (busy) return;
    const built = buildPo({ ...form, branchId, locationId }, currency);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors(new Map());
    setBusy(true);
    setError(null);
    try {
      if (po === undefined) {
        const created = await api<PurchaseOrder>("POST", "/v1/procurement/purchase-orders", {
          body: built.body,
          idempotencyKey: keyFor(JSON.stringify(built.body)),
        });
        await qc.invalidateQueries({ queryKey: procurementKeys.all(t) });
        onClose();
        router.push(`/purchasing/${created.id}`);
        return;
      }
      const { expectedOn, notes, lines } = built.body;
      const body = { version: baseVersion ?? po.version, expectedOn, notes, lines };
      await api<PurchaseOrder>(
        "PUT",
        `/v1/procurement/purchase-orders/${encodeURIComponent(po.id)}`,
        {
          body,
          idempotencyKey: keyFor(JSON.stringify(body)),
        },
      );
      await qc.invalidateQueries({ queryKey: procurementKeys.all(t) });
      onClose();
    } catch (err) {
      // A version clash means someone else changed the draft: reload it behind the dialog.
      if (po !== undefined) void qc.invalidateQueries({ queryKey: procurementKeys.all(t) });
      setError(
        actionErrorText(
          err,
          `Could not ${po === undefined ? "create" : "save"} the order. Try again.`,
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title={po === undefined ? "New purchase order" : `Edit PO ${String(po.poNo)}`}
      onClose={onClose}
    >
      <form
        className={s.form}
        onSubmit={(e) => {
          void submit(e);
        }}
      >
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
        <SelectField
          label="Supplier"
          disabled={po !== undefined}
          value={form.supplierId}
          error={errors.get("supplierId")}
          options={[
            {
              value: "",
              label: activeSuppliers.length === 0 ? "No suppliers yet" : "Pick a supplier",
            },
            ...activeSuppliers.map((x) => ({ value: x.id, label: `${x.name} (${x.currency})` })),
          ]}
          onChange={(e) => {
            pickSupplier(e.target.value);
          }}
        />
        <div className={s.grid}>
          <SelectField
            label="Branch"
            disabled={po !== undefined}
            value={branchId}
            options={activeBranches.map((b) => ({ value: b.branchId, label: b.name }))}
            onChange={(e) => {
              patch({ branchId: e.target.value, locationId: "" });
            }}
          />
          <SelectField
            label="Receive into"
            disabled={po !== undefined}
            value={locationId}
            error={errors.get("locationId")}
            options={activeLocations.map((l) => ({ value: l.locationId, label: l.name }))}
            onChange={(e) => {
              patch({ locationId: e.target.value });
            }}
          />
        </div>
        <TextField
          label="Expected on (optional)"
          type="date"
          value={form.expectedOn}
          error={errors.get("expectedOn")}
          onChange={(e) => {
            patch({ expectedOn: e.target.value });
          }}
        />
        <TextField
          label="Notes (optional)"
          value={form.notes}
          onChange={(e) => {
            patch({ notes: e.target.value });
          }}
        />
        <VariantPicker label="Add a product" onPick={addLine} />
        {errors.get("lines") === undefined ? null : <p role="alert">{errors.get("lines")}</p>}
        {form.lines.map((l) => {
          const title = titles.get(l.variantId) ?? knownTitles?.get(l.variantId) ?? "Product";
          return (
            <fieldset key={l.key} className={s.line}>
              <legend>{title}</legend>
              <TextField
                label="Quantity ordered"
                inputMode="decimal"
                value={l.qty}
                error={errors.get(`${l.key}.qty`) ?? errors.get(`${l.key}.variantId`)}
                onChange={(e) => {
                  patchLine(l.key, { qty: e.target.value });
                }}
              />
              <TextField
                label={currency === "" ? "Unit cost" : `Unit cost (${currency})`}
                inputMode="decimal"
                value={l.cost}
                error={errors.get(`${l.key}.cost`)}
                onChange={(e) => {
                  patchLine(l.key, { cost: e.target.value });
                }}
              />
              <div className={s.lineActions}>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setForm((f) => ({ ...f, lines: f.lines.filter((x) => x.key !== l.key) }));
                  }}
                >
                  {`Remove ${title}`}
                </Button>
              </div>
            </fieldset>
          );
        })}
        <Row spread>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" busy={busy} disabled={form.lines.length === 0}>
            {po === undefined ? "Create draft order" : "Save changes"}
          </Button>
        </Row>
      </form>
    </Dialog>
  );
}
