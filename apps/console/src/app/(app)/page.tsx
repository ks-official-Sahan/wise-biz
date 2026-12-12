"use client";

import Link from "next/link";
import { useState } from "react";

import { Card, Row, SkeletonRows, Stack, cx, styles } from "@/components/ui.tsx";
import { useApprovals } from "@/lib/approvals.ts";
import {
  useLiveProducts,
  useLiveSales,
  onlineTerminals,
  productLabel,
  topProducts,
  useNow,
} from "@/lib/dashboard.ts";
import { useDevices } from "@/lib/devices.ts";
import { useLowStockCount } from "@/lib/inventory.ts";
import { formatPrice } from "@/lib/pricing.ts";
import { useBranches, useInvites, useMembers, useProfile } from "@/lib/queries.ts";
import { delta, describeDelta, isoDay, shiftDays, totals } from "@/lib/reports.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./ops.module.css";

/** One home tile. A failed or forbidden query shows a dash, never breaks the page. */
interface Tile {
  readonly label: string;
  readonly href: string;
  readonly pending: boolean;
  readonly failed: boolean;
  readonly value: string;
}

export default function HomePage() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const profile = useProfile(t);
  const branches = useBranches(t);
  const members = useMembers(t);
  const invites = useInvites(t);
  const approvals = useApprovals(t);
  const devices = useDevices(t);
  const lowStock = useLowStockCount(t);
  const now = useNow();
  const currency = profile.data?.currency ?? "";
  // Today against the same weekday last week: one request over the rollups, never the raw sales.
  const [today] = useState(() => isoDay(new Date()));
  const lastWeek = shiftDays(today, -7);
  const sales = useLiveSales(t, { from: lastWeek, to: today }, currency !== "");
  const products = useLiveProducts(t, { from: today, to: today }, currency !== "");
  const mine = (sales.data ?? []).filter((r) => r.key === today || r.key === lastWeek);
  const nowSum = totals(
    mine.filter((r) => r.key === today),
    currency,
  );
  const wasSum = totals(
    mine.filter((r) => r.key === lastWeek),
    currency,
  );
  const netDelta = delta(nowSum.netMinor, wasSum.netMinor);
  const top = topProducts(products.data ?? [], currency, 5);
  const memberCount = members.data?.pages.reduce((n, p) => n + p.members.length, 0);

  const tiles: readonly Tile[] = [
    {
      label: "Branches",
      href: "/settings?tab=branches",
      pending: branches.isPending,
      failed: branches.isError,
      value: String(branches.data?.filter((b) => !b.archived).length ?? 0),
    },
    {
      label: "People",
      href: "/people",
      pending: members.isPending,
      failed: members.isError,
      value: String(memberCount ?? 0),
    },
    {
      label: "Pending invites",
      href: "/people",
      pending: invites.isPending,
      failed: invites.isError,
      value: String(invites.data?.length ?? 0),
    },
    {
      // Terminals waiting for approval plus flagged sales; one side failing leaves only the other in the count.
      label: "Pending approvals",
      href: "/approvals",
      pending: approvals.sales.isPending || approvals.devices.isPending,
      failed: approvals.sales.isError && approvals.devices.isError,
      value: approvals.label === "" ? "0" : approvals.label,
    },
    {
      label: "Terminals online",
      href: "/devices",
      pending: devices.isPending,
      failed: devices.isError,
      value: String(onlineTerminals(devices.data ?? [], now)),
    },
    {
      label: "Low stock items",
      href: "/stock",
      pending: lowStock.isPending,
      failed: lowStock.isError,
      value: String(lowStock.data ?? 0),
    },
  ];

  return (
    <Stack>
      <div>
        <p className="muted">Welcome back</p>
        <h1>{profile.data?.name ?? tenant.name}</h1>
      </div>
      {currency === "" ? null : (
        // The one figure an owner opens the console for gets the label strip; the counts below stay quiet.
        <Link href={"/reports"} className={cx(styles.labelCard, s.hero)}>
          <h2 className={styles.labelTitle}>Net sales today</h2>
          {sales.isPending ? (
            <SkeletonRows rows={1} label="Loading today's sales" />
          ) : sales.isError ? (
            <p className="muted">Today's sales could not be loaded.</p>
          ) : (
            <div aria-live="polite" className={s.heroBody}>
              <p className={styles.price}>{formatPrice(nowSum.netMinor, currency)}</p>
              <p className={styles.unit}>
                <strong className="num">{`${String(nowSum.salesCount)} sales`}</strong>
                {`. ${describeDelta(netDelta, "Same weekday last week")}`}
              </p>
            </div>
          )}
          <span className={s.go}>Open reports</span>
        </Link>
      )}
      <ul className={s.tiles} aria-label="At a glance">
        {tiles.map((tile) => (
          <li key={tile.label}>
            <Link href={tile.href as never} className={s.tile}>
              <span className={s.tileLabel}>{tile.label}</span>
              {tile.pending ? (
                <SkeletonRows rows={1} label={`Loading ${tile.label.toLowerCase()}`} />
              ) : tile.failed ? (
                <span className={cx(s.kpi, "num")}>
                  <span aria-hidden>–</span>
                  <span className="sr-only">Could not be loaded</span>
                </span>
              ) : (
                <span aria-live="polite" className={cx(s.kpi, "num")}>
                  {tile.value}
                </span>
              )}
            </Link>
          </li>
        ))}
      </ul>
      {currency === "" ? null : (
        <Card>
          <Stack>
            <h2>Top items today</h2>
            {products.isPending ? (
              <SkeletonRows rows={5} label="Loading top items" />
            ) : products.isError ? (
              <p className="muted">Top items could not be loaded.</p>
            ) : top.length === 0 ? (
              <p className="muted">No items sold yet today.</p>
            ) : (
              <>
                <ol className={cx(s.topList, styles.cascade)}>
                  {top.map((r) => (
                    <li key={r.variantId} className={s.topRow}>
                      <span className={s.topName}>{productLabel(r)}</span>
                      <span className="muted num">{`${r.qty} sold`}</span>
                      <span className={cx(s.topNet, "num")}>
                        {formatPrice(r.netMinor, currency)}
                      </span>
                    </li>
                  ))}
                </ol>
                <span className="muted">Net sales, highest first.</span>
              </>
            )}
            <Link href={"/reports"}>All products</Link>
          </Stack>
        </Card>
      )}
      <Card>
        <Stack>
          <h2>Next steps</h2>
          <Row>
            <Link className={cx(styles.button, styles.secondary)} href={"/people?invite=1"}>
              Invite a person
            </Link>
            <Link
              className={cx(styles.button, styles.secondary)}
              href={"/settings?tab=branches&new=1"}
            >
              Add a branch
            </Link>
            <Link className={cx(styles.button, styles.secondary)} href="/audit">
              Review recent changes
            </Link>
          </Row>
          <p className="muted">Tip: press Ctrl K anywhere to jump to a page or action.</p>
        </Stack>
      </Card>
    </Stack>
  );
}
