"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Alert, Button, Card, SelectField, TextField } from "@/components/ui.tsx";
import { useCommand } from "@/lib/command.ts";
import { useBranches, useLocations } from "@/lib/queries.ts";
import {
  formFromSite,
  fieldErrors,
  isStale,
  reloadSite,
  saveSite,
  storefrontKeys,
  toPutSite,
} from "@/lib/storefront.ts";

import s from "./storefront.module.css";

import type { PutSite, SiteDto, StoreForm } from "@/lib/storefront.ts";

/**
 * Store address, open switch and pickup place. Remounted (by key) when the saved version changes, so the form always
 * starts from what the server holds. Pickup is the branch and location web orders are collected from.
 */
export function SettingsCard({
  t,
  site,
  onStale,
}: {
  readonly t: string;
  readonly site: SiteDto | null;
  /** Someone saved first: the store was reloaded; the argument is the version now held. */
  readonly onStale: (version: number) => void;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState<StoreForm>(() => formFromSite(site));
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const branches = useBranches(t);
  const locations = useLocations(t, form.branchId === "" ? null : form.branchId);
  const save = useCommand<PutSite>(async (body, key) => {
    setErrors(new Map());
    try {
      qc.setQueryData(storefrontKeys.site(t), await saveSite(body, site?.version ?? 0, key));
    } catch (err) {
      if (isStale(err)) {
        onStale(await reloadSite(qc, t));
        return;
      }
      setErrors(fieldErrors(err));
      throw err;
    }
  });
  const branchOptions = [
    { value: "", label: "Choose a branch" },
    ...(branches.data ?? [])
      .filter((b) => !b.archived)
      .map((b) => ({ value: b.branchId, label: b.name })),
  ];
  const locationOptions = [
    { value: "", label: "Choose a location" },
    ...(locations.data ?? [])
      .filter((l) => !l.archived)
      .map((l) => ({ value: l.locationId, label: l.name })),
  ];
  const busy = save.busy;

  return (
    <Card>
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault();
          void save.submit(toPutSite(form));
        }}
      >
        <h2>Store settings</h2>
        {save.error === null ? null : <Alert tone="danger">{save.error}</Alert>}
        <TextField
          large
          label="Store address"
          required
          disabled={busy}
          value={form.subdomain}
          autoComplete="off"
          spellCheck={false}
          help="Letters, digits and hyphens. Your store is served at this name."
          error={errors.get("subdomain")}
          onChange={(e) => {
            setForm({ ...form, subdomain: e.target.value });
          }}
        />
        <label className={s.switchRow}>
          <input
            type="checkbox"
            role="switch"
            className={s.switch}
            checked={form.enabled}
            disabled={busy}
            onChange={(e) => {
              setForm({ ...form, enabled: e.target.checked });
            }}
          />
          <span>Store is open</span>
        </label>
        <div className={s.pair}>
          <SelectField
            label="Pickup branch"
            value={form.branchId}
            disabled={busy}
            options={branchOptions}
            help="Web orders are collected here."
            error={errors.get("pickupBranchId")}
            onChange={(e) => {
              setForm({ ...form, branchId: e.target.value, locationId: "" });
            }}
          />
          <SelectField
            label="Pickup location"
            value={form.locationId}
            disabled={busy || form.branchId === ""}
            options={locationOptions}
            error={errors.get("pickupLocationId")}
            onChange={(e) => {
              setForm({ ...form, locationId: e.target.value });
            }}
          />
        </div>
        <div>
          <Button type="submit" busy={busy} disabled={busy}>
            Save store
          </Button>
        </div>
      </form>
    </Card>
  );
}
