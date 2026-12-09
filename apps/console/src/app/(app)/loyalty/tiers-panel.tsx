"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import {
  Alert,
  Button,
  Dialog,
  Empty,
  ErrorState,
  Row,
  SkeletonRows,
  Stack,
  TextField,
  styles,
} from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import {
  TIER_FORM_EMPTY,
  buildTier,
  bpsToPercent,
  loyaltyKeys,
  tierForm,
  useTiers,
} from "@/lib/loyalty.ts";
import { useAttemptKey, useReturnFocus } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./loyalty.module.css";

import type { LoyaltyTier, TierForm } from "@/lib/loyalty.ts";

/** Tiers by rank. Accounts move tier at their next earn or reversal. There is no delete in the API. */
export function TiersPanel() {
  const { tenant } = useTenant();
  const tiers = useTiers(tenant.tenantId);
  const [editing, setEditing] = useState<LoyaltyTier | "new" | null>(null);
  const focus = useReturnFocus();

  if (tiers.isPending) return <SkeletonRows label="Loading tiers" />;
  if (tiers.isError)
    return (
      <ErrorState
        error={tiers.error}
        onRetry={() => {
          void tiers.refetch();
        }}
      />
    );
  const rows = [...tiers.data].sort((a, b) => a.rank - b.rank);
  return (
    <Stack>
      <Row spread>
        <p className={styles.muted}>
          Higher ranks are better tiers. Points earn at the tier multiplier.
        </p>
        <Button
          onClick={(e) => {
            focus.remember(e.currentTarget);
            setEditing("new");
          }}
        >
          Add tier
        </Button>
      </Row>
      {rows.length === 0 ? (
        <Empty title="No tiers yet">
          Add a tier to reward regular customers with a higher earn rate.
        </Empty>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">Tiers, lowest rank first</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col" className={s.num}>
                  Rank
                </th>
                <th scope="col" className={s.num}>
                  Lifetime points needed
                </th>
                <th scope="col" className={s.num}>
                  Earn rate
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((tier) => (
                <tr key={tier.id}>
                  <th scope="row">{tier.name}</th>
                  <td className={s.num}>{tier.rank}</td>
                  <td className={s.num}>{tier.minLifetimePoints}</td>
                  <td className={s.num}>{`${bpsToPercent(tier.multiplierBps)}%`}</td>
                  <td>
                    <Button
                      variant="secondary"
                      aria-label={`Edit tier ${tier.name}`}
                      onClick={(e) => {
                        focus.remember(e.currentTarget);
                        setEditing(tier);
                      }}
                    >
                      Edit
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing === null ? null : (
        <TierDialog
          tier={editing === "new" ? null : editing}
          onClose={() => {
            setEditing(null);
            focus.restore();
          }}
        />
      )}
    </Stack>
  );
}

function TierDialog({
  tier,
  onClose,
}: {
  readonly tier: LoyaltyTier | null;
  readonly onClose: () => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const [form, setForm] = useState<TierForm>(() =>
    tier === null ? TIER_FORM_EMPTY : tierForm(tier),
  );
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const keyFor = useAttemptKey();

  const save = useCommand<Record<string, unknown>>(
    async (body, key) => {
      if (tier === null) await api("POST", "/v1/loyalty/tiers", { body, idempotencyKey: key });
      else
        await api("PATCH", `/v1/loyalty/tiers/${encodeURIComponent(tier.id)}`, {
          body,
          idempotencyKey: key,
        });
      await qc.invalidateQueries({ queryKey: loyaltyKeys.tiers(t) });
      onClose();
    },
    undefined,
    { keyed: true },
  );

  const set = <K extends keyof TierForm>(k: K, v: TierForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
  };

  return (
    <Dialog open title={tier === null ? "Add tier" : `Edit ${tier.name}`} onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault();
          const built = buildTier(form);
          if (!built.ok) {
            setErrors(built.errors);
            return;
          }
          setErrors(new Map());
          // The id is the create's identity on the server: stable for this form content, so a retry replays.
          const body =
            tier === null ? { id: keyFor(JSON.stringify(form)), ...built.body } : built.body;
          void save.submit(body);
        }}
      >
        <Stack>
          {save.error === null ? null : <Alert tone="danger">{save.error}</Alert>}
          <TextField
            label="Name"
            required
            autoComplete="off"
            value={form.name}
            error={errors.get("name")}
            onChange={(e) => {
              set("name", e.target.value);
            }}
          />
          <TextField
            label="Rank"
            help="Higher is a better tier."
            inputMode="numeric"
            autoComplete="off"
            value={form.rank}
            error={errors.get("rank")}
            onChange={(e) => {
              set("rank", e.target.value);
            }}
          />
          <TextField
            label="Lifetime points needed"
            inputMode="numeric"
            autoComplete="off"
            value={form.minLifetimePoints}
            error={errors.get("minLifetimePoints")}
            onChange={(e) => {
              set("minLifetimePoints", e.target.value);
            }}
          />
          <TextField
            label="Earn rate, percent"
            help="100 is the standard rate. 150 earns one and a half times the points."
            inputMode="decimal"
            autoComplete="off"
            value={form.multiplierPercent}
            error={errors.get("multiplierPercent")}
            onChange={(e) => {
              set("multiplierPercent", e.target.value);
            }}
          />
          <Row spread>
            <Button variant="ghost" disabled={save.busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" busy={save.busy}>
              {tier === null ? "Add tier" : "Save tier"}
            </Button>
          </Row>
        </Stack>
      </form>
    </Dialog>
  );
}
