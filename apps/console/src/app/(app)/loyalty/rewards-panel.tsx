"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import {
  Alert,
  Badge,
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
import { ApiError, api } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import {
  REWARD_FORM_EMPTY,
  buildReward,
  loyaltyKeys,
  mutateWithVersion,
  rewardForm,
  useLoyaltySettings,
  useRewards,
} from "@/lib/loyalty.ts";
import { formatPrice } from "@/lib/pricing.ts";
import { useAttemptKey, useReturnFocus } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./loyalty.module.css";

import type { LoyaltyReward, RewardForm } from "@/lib/loyalty.ts";

/** Rewards catalogue. Deactivate a reward instead of deleting it: the API has no delete. */
export function RewardsPanel() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const rewards = useRewards(t);
  const settings = useLoyaltySettings(t);
  const [editing, setEditing] = useState<LoyaltyReward | "new" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const focus = useReturnFocus();

  if (rewards.isPending || settings.isPending) return <SkeletonRows label="Loading rewards" />;
  if (rewards.isError)
    return (
      <ErrorState
        error={rewards.error}
        onRetry={() => {
          void rewards.refetch();
        }}
      />
    );
  const currency = settings.data?.currency ?? "";
  return (
    <Stack>
      {notice === null ? null : <Alert tone="info">{notice}</Alert>}
      <Row spread>
        <p className={styles.muted}>Customers spend points on these rewards at the till.</p>
        <Button
          onClick={(e) => {
            focus.remember(e.currentTarget);
            setNotice(null);
            setEditing("new");
          }}
        >
          Add reward
        </Button>
      </Row>
      {rewards.data.length === 0 ? (
        <Empty title="No rewards yet">Add a reward customers can spend points on.</Empty>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">Rewards catalogue</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col" className={s.num}>
                  Points
                </th>
                <th scope="col" className={s.num}>
                  Value
                </th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rewards.data.map((r) => (
                <tr key={r.id}>
                  <th scope="row">{r.name}</th>
                  <td className={s.num}>{r.costPoints}</td>
                  <td className={s.num}>{formatPrice(r.valueMinor, r.currency)}</td>
                  <td>{r.active ? "Active" : <Badge>Inactive</Badge>}</td>
                  <td>
                    <Button
                      variant="secondary"
                      aria-label={`Edit reward ${r.name}`}
                      onClick={(e) => {
                        focus.remember(e.currentTarget);
                        setNotice(null);
                        setEditing(r);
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
        <RewardDialog
          reward={editing === "new" ? null : editing}
          currency={currency}
          onClose={() => {
            setEditing(null);
            focus.restore();
          }}
          onStale={() => {
            setEditing(null);
            setNotice(
              "This reward changed elsewhere, so the list was reloaded. Check it and try again.",
            );
            focus.restore();
          }}
        />
      )}
    </Stack>
  );
}

function RewardDialog({
  reward,
  currency,
  onClose,
  onStale,
}: {
  readonly reward: LoyaltyReward | null;
  readonly currency: string;
  readonly onClose: () => void;
  readonly onStale: () => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const [form, setForm] = useState<RewardForm>(() =>
    reward === null ? REWARD_FORM_EMPTY : rewardForm(reward),
  );
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const keyFor = useAttemptKey();
  // An existing reward keeps its own currency: its value text is in that currency.
  const unit = reward?.currency ?? currency;

  const save = useCommand<Record<string, unknown>>(
    async (body, key) => {
      try {
        if (reward === null)
          await api("POST", "/v1/loyalty/rewards", { body, idempotencyKey: key });
        else
          await mutateWithVersion(
            "PATCH",
            `/v1/loyalty/rewards/${encodeURIComponent(reward.id)}`,
            reward.version,
            body,
            key,
          );
      } catch (err) {
        if (err instanceof ApiError && err.status === 422)
          setErrors(new Map((err.problem.errors ?? []).map((e) => [e.path, e.message] as const)));
        // 409 or 412: the reward changed elsewhere. Reload, and close: this dialog holds the old version.
        if (err instanceof ApiError && (err.status === 409 || err.status === 412)) {
          await qc.invalidateQueries({ queryKey: loyaltyKeys.rewards(t) });
          onStale();
          return;
        }
        throw err;
      }
      await qc.invalidateQueries({ queryKey: loyaltyKeys.rewards(t) });
      onClose();
    },
    undefined,
    { keyed: true },
  );

  const set = <K extends keyof RewardForm>(k: K, v: RewardForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
  };

  return (
    <Dialog open title={reward === null ? "Add reward" : `Edit ${reward.name}`} onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault();
          const built = buildReward(form, unit);
          if (!built.ok) {
            setErrors(built.errors);
            return;
          }
          setErrors(new Map());
          // The id is the create's identity on the server: stable for this form content, so a retry replays.
          const body =
            reward === null ? { id: keyFor(JSON.stringify(form)), ...built.body } : built.body;
          void save.submit(body);
        }}
      >
        <Stack>
          {save.error === null ? null : <Alert tone="danger">{save.error}</Alert>}
          {unit === "" ? (
            <Alert tone="info">
              Set up the programme first. Rewards are valued in its currency.
            </Alert>
          ) : null}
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
            label="Points needed"
            inputMode="numeric"
            autoComplete="off"
            value={form.costPoints}
            error={errors.get("costPoints")}
            onChange={(e) => {
              set("costPoints", e.target.value);
            }}
          />
          <TextField
            label={`Value in ${unit === "" ? "the currency" : unit}`}
            help="What the reward is worth at the till."
            inputMode="decimal"
            autoComplete="off"
            value={form.value}
            error={errors.get("value") ?? errors.get("valueMinor") ?? errors.get("currency")}
            onChange={(e) => {
              set("value", e.target.value);
            }}
          />
          <label className={s.check}>
            <input
              type="checkbox"
              checked={form.active}
              onChange={(e) => {
                set("active", e.target.checked);
              }}
            />
            Offer this reward at the till
          </label>
          <Row spread>
            <Button variant="ghost" disabled={save.busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" busy={save.busy} disabled={unit === ""}>
              {reward === null ? "Add reward" : "Save reward"}
            </Button>
          </Row>
        </Stack>
      </form>
    </Dialog>
  );
}
