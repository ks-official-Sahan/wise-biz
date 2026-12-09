"use client";

import { Alert, Button, SelectField, TextField } from "@/components/ui.tsx";
import { VariantPicker } from "@/components/variant-picker.tsx";
import { useBranches, useLocations } from "@/lib/queries.ts";

import s from "./orders.module.css";

import type { Hit } from "@/components/variant-picker.tsx";
import type { DraftLine } from "@/lib/orders.ts";

/** Branch and location as the pickers show them: the first active choice when none is picked yet. */
export function usePlaces(
  t: string,
  pick: { readonly branchId: string; readonly locationId: string },
) {
  const branches = useBranches(t);
  const active = (branches.data ?? []).filter((b) => !b.archived);
  const branchId = active.some((b) => b.branchId === pick.branchId)
    ? pick.branchId
    : (active[0]?.branchId ?? "");
  const locations = useLocations(t, branchId === "" ? null : branchId);
  const activeLocations = (locations.data ?? []).filter((l) => !l.archived);
  const locationId = activeLocations.some((l) => l.locationId === pick.locationId)
    ? pick.locationId
    : (activeLocations[0]?.locationId ?? "");
  return { branchId, locationId, branches: active, locations: activeLocations };
}

export type Place = ReturnType<typeof usePlaces>;

export function PlaceFields({
  place,
  errors,
  onBranch,
  onLocation,
}: {
  readonly place: Place;
  readonly errors: ReadonlyMap<string, string>;
  readonly onBranch: (branchId: string) => void;
  readonly onLocation: (locationId: string) => void;
}) {
  return (
    <div className={s.grid}>
      <SelectField
        label="Branch"
        value={place.branchId}
        error={errors.get("branchId")}
        options={place.branches.map((b) => ({ value: b.branchId, label: b.name }))}
        onChange={(e) => {
          onBranch(e.target.value);
        }}
      />
      <SelectField
        label="Location"
        value={place.locationId}
        error={errors.get("locationId")}
        options={place.locations.map((l) => ({ value: l.locationId, label: l.name }))}
        onChange={(e) => {
          onLocation(e.target.value);
        }}
      />
    </div>
  );
}

/** Product search plus one quantity per line. Lines are variant and quantity only: the server prices them. */
export function LinesEditor({
  lines,
  titles,
  errors,
  onPick,
  onQty,
  onRemove,
}: {
  readonly lines: readonly DraftLine[];
  readonly titles: ReadonlyMap<string, string>;
  readonly errors: ReadonlyMap<string, string>;
  readonly onPick: (hit: Hit) => void;
  readonly onQty: (key: string, qty: string) => void;
  readonly onRemove: (key: string) => void;
}) {
  return (
    <>
      <VariantPicker label="Add a product" onPick={onPick} />
      {errors.get("lines") === undefined ? null : (
        <Alert tone="danger">{errors.get("lines")}</Alert>
      )}
      {lines.map((l) => {
        const title = titles.get(l.variantId) ?? "Product";
        return (
          <fieldset key={l.key} className={s.line}>
            <legend>{title}</legend>
            <TextField
              label="Quantity"
              inputMode="decimal"
              value={l.qty}
              error={errors.get(`${l.key}.qty`) ?? errors.get(`${l.key}.variantId`)}
              onChange={(e) => {
                onQty(l.key, e.target.value);
              }}
            />
            <div className={s.lineActions}>
              <Button
                variant="ghost"
                onClick={() => {
                  onRemove(l.key);
                }}
              >
                {`Remove ${title}`}
              </Button>
            </div>
          </fieldset>
        );
      })}
    </>
  );
}

/** Same title the purchasing screens show for a variant. */
export const variantTitle = (v: { readonly productName: string; readonly name: string }): string =>
  `${v.productName} · ${v.name}`;
