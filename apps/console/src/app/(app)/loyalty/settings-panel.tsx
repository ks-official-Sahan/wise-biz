"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import {
  Alert,
  Button,
  Row,
  SkeletonRows,
  Stack,
  TextField,
  ErrorState,
} from "@/components/ui.tsx";
import { ApiError } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import {
  SETTINGS_FORM_EMPTY,
  buildSettings,
  loyaltyKeys,
  mutateWithVersion,
  settingsForm,
  useLoyaltySettings,
} from "@/lib/loyalty.ts";
import { useProfile } from "@/lib/queries.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./loyalty.module.css";

import type { LoyaltySettingsView, SettingsBody, SettingsForm } from "@/lib/loyalty.ts";

/** Program settings. Version 0 means never configured: the first save creates them. */
export function SettingsPanel() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const settings = useLoyaltySettings(t);
  const profile = useProfile(t);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // A new programme takes its currency from the business profile, read once when the form mounts.
  if (settings.isPending || (settings.data?.version === 0 && profile.isPending))
    return <SkeletonRows label="Loading loyalty settings" />;
  if (settings.isError)
    return (
      <ErrorState
        error={settings.error}
        onRetry={() => {
          void settings.refetch();
        }}
      />
    );
  return (
    <Stack>
      {savedAt === null ? null : <Alert tone="success">Settings saved.</Alert>}
      {notice === null ? null : <Alert tone="info">{notice}</Alert>}
      {/* Keyed by version: after a save or a reload the form restarts from what the server stored. */}
      <SettingsEditor
        key={settings.data.version}
        view={settings.data}
        defaultCurrency={profile.data?.currency ?? ""}
        onSaved={() => {
          setNotice(null);
          setSavedAt(Date.now());
        }}
        onStale={() => {
          setSavedAt(null);
          setNotice(
            "These settings changed elsewhere, so they were reloaded. Check them and save again.",
          );
        }}
      />
    </Stack>
  );
}

function SettingsEditor({
  view,
  defaultCurrency,
  onSaved,
  onStale,
}: {
  readonly view: LoyaltySettingsView;
  readonly defaultCurrency: string;
  readonly onSaved: () => void;
  readonly onStale: () => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const [form, setForm] = useState<SettingsForm>(() =>
    view.version === 0 ? { ...SETTINGS_FORM_EMPTY, currency: defaultCurrency } : settingsForm(view),
  );
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());

  const save = useCommand<{ readonly version: number; readonly body: SettingsBody }>(
    async ({ version, body }, key) => {
      try {
        await mutateWithVersion("PUT", "/v1/loyalty/settings", version, body, key);
      } catch (err) {
        if (err instanceof ApiError && err.status === 422)
          setErrors(new Map((err.problem.errors ?? []).map((e) => [e.path, e.message] as const)));
        // 409 or 412: someone else saved first. Reload what is stored; the form restarts from it.
        if (err instanceof ApiError && (err.status === 409 || err.status === 412)) {
          await qc.invalidateQueries({ queryKey: loyaltyKeys.settings(t) });
          onStale();
          return;
        }
        throw err;
      }
      onSaved();
      await qc.invalidateQueries({ queryKey: loyaltyKeys.all(t) });
    },
    undefined,
    { keyed: true },
  );

  const set = <K extends keyof SettingsForm>(k: K, v: SettingsForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
  };

  return (
    <form
      className={s.form}
      aria-label="Loyalty settings"
      onSubmit={(e) => {
        e.preventDefault();
        const built = buildSettings(form);
        if (!built.ok) {
          setErrors(built.errors);
          return;
        }
        setErrors(new Map());
        void save.submit({ version: view.version, body: built.body });
      }}
    >
      {save.error === null ? null : <Alert tone="danger">{save.error}</Alert>}
      {view.version === 0 ? (
        <Alert tone="info">The programme is not set up yet. Saving creates it.</Alert>
      ) : null}
      <label className={s.check}>
        <input
          type="checkbox"
          checked={form.enabled}
          onChange={(e) => {
            set("enabled", e.target.checked);
          }}
        />
        Loyalty programme is on
      </label>
      <div className={s.grid}>
        <TextField
          label="Currency"
          help="Three letters, such as LKR. Points are valued in this currency."
          autoComplete="off"
          value={form.currency}
          error={errors.get("currency")}
          onChange={(e) => {
            set("currency", e.target.value);
          }}
        />
        <TextField
          label="Minor units per point"
          help="Spend that earns one point. 100 means one point per 1.00 spent in a currency with two decimals."
          inputMode="numeric"
          autoComplete="off"
          value={form.earnMinorPerPoint}
          error={errors.get("earnMinorPerPoint")}
          onChange={(e) => {
            set("earnMinorPerPoint", e.target.value);
          }}
        />
        <TextField
          label="Value of one point, minor units"
          help="What one point is worth when redeemed. 1 means one minor unit."
          inputMode="numeric"
          autoComplete="off"
          value={form.pointValueMinor}
          error={errors.get("pointValueMinor")}
          onChange={(e) => {
            set("pointValueMinor", e.target.value);
          }}
        />
        <TextField
          label="Points expire after, months"
          help="Leave blank so points never expire."
          inputMode="numeric"
          autoComplete="off"
          value={form.expiryMonths}
          error={errors.get("expiryMonths")}
          onChange={(e) => {
            set("expiryMonths", e.target.value);
          }}
        />
        <TextField
          label="Offline redemption cap, percent"
          help="The most of a sale that points may pay while the terminal is offline."
          inputMode="decimal"
          autoComplete="off"
          value={form.offlineCapPercent}
          error={errors.get("offlineCapBps")}
          onChange={(e) => {
            set("offlineCapPercent", e.target.value);
          }}
        />
        <TextField
          label="Offline redemption cap, amount"
          help="Optional largest offline amount. Leave blank for no maximum."
          inputMode="decimal"
          autoComplete="off"
          value={form.offlineCapMax}
          error={errors.get("offlineCapMaxMinor")}
          onChange={(e) => {
            set("offlineCapMax", e.target.value);
          }}
        />
        <TextField
          label="Pending redemption time, minutes"
          help="How long an offline redemption waits for its sale to sync."
          inputMode="numeric"
          autoComplete="off"
          value={form.pendingTtlMinutes}
          error={errors.get("pendingTtlMinutes")}
          onChange={(e) => {
            set("pendingTtlMinutes", e.target.value);
          }}
        />
      </div>
      <Row spread>
        <span />
        <Button type="submit" busy={save.busy}>
          Save settings
        </Button>
      </Row>
    </form>
  );
}
