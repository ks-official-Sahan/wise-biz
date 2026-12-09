"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import {
  Alert,
  Badge,
  Button,
  Dialog,
  Empty,
  ErrorState,
  Row,
  SelectField,
  SkeletonRows,
  Stack,
  TextField,
  styles,
} from "@/components/ui.tsx";
import { ApiError, api } from "@/lib/api.ts";
import { useCategories } from "@/lib/catalog.ts";
import { useCommand } from "@/lib/command.ts";
import {
  EARN_RULE_FORM_EMPTY,
  buildEarnRule,
  earnRuleForm,
  earnTargetName,
  loyaltyKeys,
  multiplierText,
  mutateWithVersion,
  useEarnRules,
  windowText,
} from "@/lib/loyalty.ts";
import { mayShow, useHeldPermissions } from "@/lib/permissions.ts";
import { usePromotions } from "@/lib/pricing.ts";
import { useReturnFocus } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./loyalty.module.css";

import type { EarnRule, EarnRuleBody, EarnRuleForm } from "@/lib/loyalty.ts";
import type { Promotion } from "@/lib/pricing.ts";

const KIND_LABEL: Readonly<Record<EarnRule["kind"], string>> = {
  category: "Category",
  promotion: "Promotion",
};

/** Extra points on items in a category or on a promotion. Deactivate a rule instead of deleting it: the API has no delete. */
export function EarnRulesPanel() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const rules = useEarnRules(t);
  const categories = useCategories(t);
  const promotions = usePromotions(t, "all");
  const canWrite = mayShow(useHeldPermissions(t).data, "loyalty:write");
  const [editing, setEditing] = useState<EarnRule | "new" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const focus = useReturnFocus();

  const names = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of categories.data ?? []) m.set(c.id, c.name);
    for (const p of promotions.data?.pages.flatMap((pg) => pg.items) ?? []) m.set(p.id, p.name);
    return m;
  }, [categories.data, promotions.data]);

  if (rules.isPending || categories.isPending) return <SkeletonRows label="Loading earn rules" />;
  if (rules.isError)
    return (
      <ErrorState
        error={rules.error}
        onRetry={() => {
          void rules.refetch();
        }}
      />
    );

  const onStale = () => {
    setEditing(null);
    setNotice("This rule changed elsewhere, so the list was reloaded. Check it and try again.");
    focus.restore();
  };
  const promotionList: readonly Promotion[] = promotions.data?.pages.flatMap((p) => p.items) ?? [];
  const editingRule = editing === "new" || editing === null ? null : editing;

  return (
    <Stack>
      {notice === null ? null : <Alert tone="info">{notice}</Alert>}
      <Row spread>
        <p className={styles.muted}>
          Bonus points for items in a category or on a promotion. One active rule per category or
          promotion.
        </p>
        {canWrite ? (
          <Button
            onClick={(e) => {
              focus.remember(e.currentTarget);
              setNotice(null);
              setEditing("new");
            }}
          >
            Add earn rule
          </Button>
        ) : null}
      </Row>
      {rules.data.length === 0 ? (
        <Empty title="No earn rules yet">
          Add a rule to give extra points on a category or promotion.
        </Empty>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">Earn rules</caption>
            <thead>
              <tr>
                <th scope="col">Applies to</th>
                <th scope="col">Multiplier</th>
                <th scope="col">Window</th>
                <th scope="col">Status</th>
                {canWrite ? (
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {rules.data.map((r) => {
                const name = earnTargetName(r, names);
                return (
                  <tr key={r.id}>
                    <th scope="row">
                      {name} <span className={styles.muted}>({KIND_LABEL[r.kind]})</span>
                    </th>
                    <td className={s.num}>{multiplierText(r.multiplierBps)}</td>
                    <td>{windowText(r)}</td>
                    <td>{r.active ? "Active" : <Badge>Inactive</Badge>}</td>
                    {canWrite ? (
                      <td>
                        <Row>
                          <Button
                            variant="secondary"
                            aria-label={`Edit earn rule for ${name}`}
                            onClick={(e) => {
                              focus.remember(e.currentTarget);
                              setNotice(null);
                              setEditing(r);
                            }}
                          >
                            Edit
                          </Button>
                          {r.active ? (
                            <DeactivateButton rule={r} name={name} onStale={onStale} />
                          ) : null}
                        </Row>
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {editing === null ? null : (
        <EarnRuleDialog
          rule={editingRule}
          targetName={editingRule === null ? "" : earnTargetName(editingRule, names)}
          categories={categories.data ?? []}
          promotions={promotionList}
          onClose={() => {
            setEditing(null);
            focus.restore();
          }}
          onStale={onStale}
        />
      )}
    </Stack>
  );
}

/** Sets active = false with the version the list showed. A stale version reloads the list instead. */
function DeactivateButton({
  rule,
  name,
  onStale,
}: {
  readonly rule: EarnRule;
  readonly name: string;
  readonly onStale: () => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const cmd = useCommand<{ readonly id: string; readonly version: number }>(
    async (arg, key) => {
      try {
        await mutateWithVersion(
          "PATCH",
          `/v1/loyalty/earn-rules/${encodeURIComponent(arg.id)}`,
          arg.version,
          { active: false },
          key,
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 412) {
          await qc.invalidateQueries({ queryKey: loyaltyKeys.earnRules(t) });
          onStale();
          return;
        }
        throw err;
      }
      await qc.invalidateQueries({ queryKey: loyaltyKeys.earnRules(t) });
    },
    undefined,
    { keyed: true },
  );
  return (
    <>
      <Button
        variant="secondary"
        busy={cmd.busy}
        aria-label={`Deactivate earn rule for ${name}`}
        onClick={() => {
          void cmd.submit({ id: rule.id, version: rule.version });
        }}
      >
        Deactivate
      </Button>
      {cmd.error === null ? null : <Alert tone="danger">{cmd.error}</Alert>}
    </>
  );
}

function EarnRuleDialog({
  rule,
  targetName,
  categories,
  promotions,
  onClose,
  onStale,
}: {
  readonly rule: EarnRule | null;
  readonly targetName: string;
  readonly categories: readonly { readonly id: string; readonly name: string }[];
  readonly promotions: readonly Promotion[];
  readonly onClose: () => void;
  readonly onStale: () => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const [form, setForm] = useState<EarnRuleForm>(() =>
    rule === null ? EARN_RULE_FORM_EMPTY : earnRuleForm(rule),
  );
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());

  const targets =
    form.kind === "category"
      ? categories.map((c) => ({ value: c.id, label: c.name }))
      : promotions
          .filter((p) => p.status !== "archived")
          .map((p) => ({ value: p.id, label: p.name }));

  const save = useCommand<Record<string, unknown>>(
    async (body, key) => {
      try {
        if (rule === null)
          await api("POST", "/v1/loyalty/earn-rules", { body, idempotencyKey: key });
        else
          await mutateWithVersion(
            "PATCH",
            `/v1/loyalty/earn-rules/${encodeURIComponent(rule.id)}`,
            rule.version,
            body,
            key,
          );
      } catch (err) {
        if (err instanceof ApiError && err.status === 422)
          setErrors(new Map((err.problem.errors ?? []).map((e) => [e.path, e.message] as const)));
        // Edit only: 412 is a stale version (reload and close). 409 is a second active rule for the target.
        if (err instanceof ApiError && err.status === 412) {
          await qc.invalidateQueries({ queryKey: loyaltyKeys.earnRules(t) });
          onStale();
          return;
        }
        if (err instanceof ApiError && err.status === 409) {
          setErrors(
            new Map([
              [
                rule === null ? "targetId" : "active",
                "An active rule already covers this category or promotion. Deactivate it first.",
              ],
            ]),
          );
        }
        throw err;
      }
      await qc.invalidateQueries({ queryKey: loyaltyKeys.earnRules(t) });
      onClose();
    },
    undefined,
    { keyed: true },
  );

  const set = <K extends keyof EarnRuleForm>(k: K, v: EarnRuleForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
  };

  return (
    <Dialog
      open
      title={rule === null ? "Add earn rule" : `Edit earn rule for ${targetName}`}
      onClose={onClose}
    >
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault();
          const built = buildEarnRule(form, rule);
          if (!built.ok) {
            setErrors(built.errors);
            return;
          }
          setErrors(new Map());
          // The API takes only these four on PATCH (kind and target are fixed once made).
          const b: EarnRuleBody = built.body;
          const body: Record<string, unknown> =
            rule === null
              ? { ...b }
              : {
                  multiplierBps: b.multiplierBps,
                  startsAt: b.startsAt,
                  endsAt: b.endsAt,
                  active: b.active,
                };
          void save.submit(body);
        }}
      >
        <Stack>
          {save.error === null ? null : <Alert tone="danger">{save.error}</Alert>}
          {rule === null ? (
            <>
              <SelectField
                label="Applies to"
                value={form.kind}
                options={[
                  { value: "category", label: "Category" },
                  { value: "promotion", label: "Promotion" },
                ]}
                onChange={(e) => {
                  setForm((f) => ({
                    ...f,
                    kind: e.target.value === "promotion" ? "promotion" : "category",
                    targetId: "",
                  }));
                }}
              />
              <SelectField
                label={form.kind === "category" ? "Category" : "Promotion"}
                value={form.targetId}
                options={[{ value: "", label: "Choose one" }, ...targets]}
                error={errors.get("targetId")}
                onChange={(e) => {
                  set("targetId", e.target.value);
                }}
              />
            </>
          ) : (
            <p>
              <span className={styles.muted}>Applies to: </span>
              {targetName} ({KIND_LABEL[rule.kind]})
            </p>
          )}
          <TextField
            label="Multiplier"
            help="1 is standard. 1.5 gives half as many points again. Up to 10."
            inputMode="decimal"
            autoComplete="off"
            value={form.multiplier}
            error={errors.get("multiplierBps")}
            onChange={(e) => {
              set("multiplier", e.target.value);
            }}
          />
          <TextField
            label="Starts (optional)"
            type="datetime-local"
            value={form.startsAt}
            error={errors.get("startsAt")}
            onChange={(e) => {
              set("startsAt", e.target.value);
            }}
          />
          <TextField
            label="Ends (optional)"
            type="datetime-local"
            value={form.endsAt}
            error={errors.get("endsAt")}
            onChange={(e) => {
              set("endsAt", e.target.value);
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
            Rule is active
          </label>
          {errors.get("active") === undefined ? null : (
            <Alert tone="danger">{errors.get("active")}</Alert>
          )}
          <Row spread>
            <Button variant="ghost" disabled={save.busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" busy={save.busy}>
              {rule === null ? "Add rule" : "Save rule"}
            </Button>
          </Row>
        </Stack>
      </form>
    </Dialog>
  );
}
