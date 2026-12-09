"use client";

import { useState } from "react";

import { Empty, ErrorState, SelectField, SkeletonRows, Stack, styles } from "@/components/ui.tsx";
import { recentMonths, useOperatorLeaderboard } from "@/lib/loyalty.ts";
import { useBranches } from "@/lib/queries.ts";
import { operatorLabel, useOperatorNames } from "@/lib/sales.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./loyalty.module.css";

/** Operator points for one branch and one UTC month. Points and rank only; names come from the members list. */
export function OperatorsPanel() {
  const { tenant, userId } = useTenant();
  const t = tenant.tenantId;
  const branches = useBranches(t);
  const [months] = useState(() => recentMonths(new Date(), 12));
  const [month, setMonth] = useState(() => months[0]?.value ?? "");
  const [picked, setPicked] = useState("");
  // Until the user picks, the first branch is shown.
  const branchId = picked !== "" ? picked : (branches.data?.[0]?.branchId ?? "");
  const board = useOperatorLeaderboard(t, branchId, month);
  const names = useOperatorNames(t, userId);

  if (branches.isPending) return <SkeletonRows label="Loading branches" />;
  if (branches.isError)
    return (
      <ErrorState
        error={branches.error}
        onRetry={() => {
          void branches.refetch();
        }}
      />
    );

  return (
    <Stack>
      <div className={s.grid}>
        <SelectField
          label="Branch"
          value={branchId}
          options={branches.data.map((b) => ({ value: b.branchId, label: b.name }))}
          onChange={(e) => {
            setPicked(e.target.value);
          }}
        />
        <SelectField
          label="Month (UTC)"
          value={month}
          options={months.map((m) => ({ value: m.value, label: m.label }))}
          onChange={(e) => {
            setMonth(e.target.value);
          }}
        />
      </div>
      {branchId === "" ? (
        <Empty title="No branches yet">Add a branch to see its operator points.</Empty>
      ) : board.isPending ? (
        <SkeletonRows label="Loading operator points" />
      ) : board.isError ? (
        <ErrorState
          error={board.error}
          onRetry={() => {
            void board.refetch();
          }}
        />
      ) : board.data.length === 0 ? (
        <Empty title="No operator points this month">
          Points appear here once operators earn them in the chosen month.
        </Empty>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">Operator points leaderboard</caption>
            <thead>
              <tr>
                <th scope="col">Rank</th>
                <th scope="col">Operator</th>
                <th scope="col" className={s.num}>
                  Points
                </th>
              </tr>
            </thead>
            <tbody>
              {board.data.map((r) => (
                <tr key={r.operatorId}>
                  <td className={s.num}>{r.rank}</td>
                  <td>{operatorLabel(r.operatorId, names)}</td>
                  <td className={s.num}>{r.points}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Stack>
  );
}
