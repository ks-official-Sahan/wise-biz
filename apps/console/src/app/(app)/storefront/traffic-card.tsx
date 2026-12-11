"use client";

import { useState } from "react";

import { BarChart } from "@/components/bar-chart.tsx";
import { Card, Empty, ErrorState, SkeletonRows, Stack } from "@/components/ui.tsx";
import {
  RANGES,
  changeVsPrevious,
  formatConversion,
  useStorefrontAnalytics,
} from "@/lib/storefront.ts";

import s from "./storefront.module.css";

import type { Range, Ranked, SiteAnalytics } from "@/lib/storefront.ts";

/** Visits, orders and conversion for the chosen range, with the daily chart and the top lists. */
export function TrafficCard({ t }: { readonly t: string }) {
  const [range, setRange] = useState<Range>(30);
  const q = useStorefrontAnalytics(t, range);
  const data = q.data;

  return (
    <Card>
      <Stack>
        <div className={s.spread}>
          <h2>Traffic</h2>
          <div className={s.segmented} role="group" aria-label="Date range">
            {RANGES.map((r) => (
              <button
                key={r}
                type="button"
                className={s.seg}
                aria-pressed={range === r}
                onClick={() => {
                  setRange(r);
                }}
              >
                {`${String(r)} days`}
              </button>
            ))}
          </div>
        </div>
        {q.isPending ? (
          <SkeletonRows rows={4} label="Loading traffic" />
        ) : q.isError ? (
          <ErrorState
            error={q.error}
            onRetry={() => {
              void q.refetch();
            }}
          />
        ) : data?.traffic === null || data === undefined ? (
          <Empty title="No visits recorded yet." />
        ) : (
          <TrafficBody
            traffic={data.traffic}
            orders={data.totals.orders}
            conversion={data.totals.conversionRate}
            range={range}
          />
        )}
      </Stack>
    </Card>
  );
}

function TrafficBody({
  traffic,
  orders,
  conversion,
  range,
}: {
  readonly traffic: SiteAnalytics;
  readonly orders: number;
  readonly conversion: number | null;
  readonly range: Range;
}) {
  const { totals } = traffic;
  return (
    <>
      <dl className={s.kpis}>
        <Kpi
          label="Views"
          value={totals.views}
          note={changeVsPrevious(totals.views, totals.previousViews)}
        />
        <Kpi
          label="Visitors"
          value={totals.visitors}
          note={changeVsPrevious(totals.visitors, totals.previousVisitors)}
        />
        <Kpi label="Orders" value={orders} note={`In the last ${String(range)} days`} />
        <Kpi label="Conversion" value={formatConversion(conversion)} note="Orders per visitor" />
      </dl>
      <BarChart
        series={traffic.days.map((d) => ({ day: d.day, minor: d.views }))}
        label="Daily views"
        format={(n) => `${String(n)} views`}
      />
      <div className={s.lists}>
        <RankedList title="Top pages" rows={traffic.pages} />
        <RankedList title="Top referrers" rows={traffic.referrers} />
      </div>
    </>
  );
}

function Kpi({
  label,
  value,
  note,
}: {
  readonly label: string;
  readonly value: number | string;
  readonly note: string;
}) {
  return (
    <div className={s.kpi}>
      <dt>{label}</dt>
      <dd className={s.kpiValue}>{String(value)}</dd>
      <dd className={s.help}>{note}</dd>
    </div>
  );
}

function RankedList({ title, rows }: { readonly title: string; readonly rows: readonly Ranked[] }) {
  return (
    <section>
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <p className={s.help}>Nothing yet.</p>
      ) : (
        <ul className={s.plain}>
          {rows.map((r) => (
            <li key={r.label} className={s.rankRow}>
              <span className={s.truncate}>{r.label}</span>
              <span className={s.num}>{String(r.value)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
