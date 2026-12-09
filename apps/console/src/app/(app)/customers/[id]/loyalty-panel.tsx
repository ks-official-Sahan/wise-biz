"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import {
  Alert,
  Button,
  Card,
  Empty,
  ErrorState,
  Row,
  SkeletonRows,
  Stack,
  TextField,
  styles,
} from "@/components/ui.tsx";
import { api, isNotFound } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import {
  buildAdjust,
  customerKeys,
  entryKindText,
  signedPoints,
  useLoyaltyAccount,
  useLoyaltyLedger,
  type AdjustForm,
} from "@/lib/customers.ts";
import { mayShow, useHeldPermissions } from "@/lib/permissions.ts";
import { useAttemptKey } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../customers.module.css";

interface Tier {
  readonly id: string;
  readonly name: string;
}

/** Points balance, tier, statement and a manual correction. The adjust form needs loyalty:adjust on the server. */
export function LoyaltyPanel({ customerId }: { readonly customerId: string }) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const account = useLoyaltyAccount(t, customerId);
  const canAdjust = mayShow(useHeldPermissions(t).data, "loyalty:adjust");
  const tiers = useQuery({
    queryKey: [t, "loyalty", "tiers"],
    queryFn: ({ signal }) => api<{ items: Tier[] }>("GET", "/v1/loyalty/tiers", { signal }),
    staleTime: 5 * 60_000,
  });

  return (
    <Card>
      <Stack>
        <h2>Loyalty</h2>
        {account.isPending ? <SkeletonRows label="Loading loyalty account" /> : null}
        {account.isError && isNotFound(account.error) ? (
          <Empty title="No loyalty account">
            No account yet, or your role may not view it. An adjustment below starts one.
          </Empty>
        ) : null}
        {account.isError && !isNotFound(account.error) ? (
          <ErrorState
            error={account.error}
            onRetry={() => {
              void account.refetch();
            }}
          />
        ) : null}
        {account.data === undefined ? null : (
          <>
            <dl className={s.grid}>
              <div>
                <dt className={styles.muted}>Balance</dt>
                <dd className={s.points}>{`${String(account.data.balance)} points`}</dd>
              </div>
              <div>
                <dt className={styles.muted}>Lifetime earned</dt>
                <dd>{`${String(account.data.lifetimeEarned)} points`}</dd>
              </div>
              <div>
                <dt className={styles.muted}>Tier</dt>
                <dd>
                  {account.data.tierId === null
                    ? "No tier"
                    : (tiers.data?.items.find((x) => x.id === account.data.tierId)?.name ?? "Tier")}
                </dd>
              </div>
              <div>
                <dt className={styles.muted}>Status</dt>
                <dd>{account.data.status === "active" ? "Active" : "Closed"}</dd>
              </div>
            </dl>
            <Ledger customerId={customerId} />
          </>
        )}
        {account.isPending ||
        (account.isError && !isNotFound(account.error)) ||
        !canAdjust ? null : (
          <AdjustForm customerId={customerId} />
        )}
      </Stack>
    </Card>
  );
}

function Ledger({ customerId }: { readonly customerId: string }) {
  const { tenant } = useTenant();
  const ledger = useLoyaltyLedger(tenant.tenantId, customerId);
  const rows = ledger.data?.pages.flatMap((p) => p.items) ?? [];
  if (ledger.isPending) return <SkeletonRows label="Loading points statement" />;
  if (ledger.isError)
    return (
      <ErrorState
        error={ledger.error}
        onRetry={() => {
          void ledger.refetch();
        }}
      />
    );
  if (rows.length === 0)
    return <Empty title="No points movements yet">Earned and spent points appear here.</Empty>;
  return (
    <Stack>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="sr-only">Points statement, newest first</caption>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Event</th>
              <th scope="col" className={s.num}>
                Points
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id}>
                <td className={s.nowrap}>{e.occurredAt.slice(0, 10)}</td>
                <td>{entryKindText(e.entryKind)}</td>
                <td className={s.num}>{signedPoints(e.points)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {ledger.hasNextPage ? (
        <Button
          variant="secondary"
          busy={ledger.isFetchingNextPage}
          onClick={() => {
            void ledger.fetchNextPage();
          }}
        >
          Load more
        </Button>
      ) : null}
    </Stack>
  );
}

function AdjustForm({ customerId }: { readonly customerId: string }) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const [form, setForm] = useState<AdjustForm>({ points: "", reason: "" });
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  // Counts successful adjustments: the same numbers typed again after one is a new adjustment, not a replay.
  const [done, setDone] = useState(0);
  const keyFor = useAttemptKey();

  const adjust = useCommand<Record<string, unknown>>(
    async (body, key) => {
      await api("POST", "/v1/loyalty/adjustments", { body, idempotencyKey: key });
      setForm({ points: "", reason: "" });
      setDone((n) => n + 1);
      await qc.invalidateQueries({ queryKey: customerKeys.loyalty(t) });
    },
    undefined,
    { keyed: true },
  );

  return (
    <form
      className={s.form}
      aria-label="Adjust points"
      onSubmit={(e) => {
        e.preventDefault();
        // The id is the adjustment's identity on the server: stable for this content, so a retry never applies twice.
        const built = buildAdjust(customerId, keyFor(JSON.stringify([done, form])), form);
        if (!built.ok) {
          setErrors(built.errors);
          return;
        }
        setErrors(new Map());
        void adjust.submit(built.body);
      }}
    >
      <h3>Adjust points</h3>
      <p className={styles.muted}>
        Use a plus or minus. Every adjustment needs a reason and is audited.
      </p>
      {adjust.error === null ? null : <Alert tone="danger">{adjust.error}</Alert>}
      <div className={s.grid}>
        <TextField
          label="Points, plus or minus"
          inputMode="numeric"
          autoComplete="off"
          value={form.points}
          error={errors.get("points")}
          onChange={(e) => {
            setForm((f) => ({ ...f, points: e.target.value }));
          }}
        />
        <TextField
          label="Reason"
          required
          value={form.reason}
          error={errors.get("reason")}
          onChange={(e) => {
            setForm((f) => ({ ...f, reason: e.target.value }));
          }}
        />
      </div>
      <Row spread>
        <span />
        <Button type="submit" busy={adjust.busy}>
          Adjust points
        </Button>
      </Row>
    </form>
  );
}
