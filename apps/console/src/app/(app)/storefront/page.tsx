"use client";

import { useQueryClient } from "@tanstack/react-query";

import { Badge, ErrorState, Row, SkeletonRows, Stack } from "@/components/ui.tsx";
import { storeStatus, storeUrl, useSite } from "@/lib/storefront.ts";
import { useTenant } from "@/lib/tenant.tsx";

import { DomainCard } from "./domain-card.tsx";
import { SettingsCard } from "./settings-card.tsx";
import s from "./storefront.module.css";
import { TrafficCard } from "./traffic-card.tsx";

export default function StorefrontPage() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const site = useSite(t);
  const qc = useQueryClient();
  const data = site.data ?? null;
  const url = data === null ? "" : storeUrl(data);
  const status = storeStatus(data);

  return (
    <Stack>
      <Row spread>
        <h1>Online store</h1>
        {data === null ? null : (
          <Badge tone={status === "Live" ? "accent" : "neutral"}>{status}</Badge>
        )}
      </Row>
      {data === null ? null : (
        <p className={s.address}>
          <a href={url} rel="noopener noreferrer">
            {url}
          </a>
        </p>
      )}
      {site.isPending ? (
        <SkeletonRows rows={6} label="Loading the online store" />
      ) : site.isError ? (
        <ErrorState
          error={site.error}
          onRetry={() => {
            void qc.invalidateQueries({ queryKey: [t, "storefront"] });
          }}
        />
      ) : (
        <>
          <SettingsCard key={String(data?.version ?? "new")} t={t} site={data} />
          <DomainCard key={`d-${String(data?.version ?? "new")}`} t={t} site={data} />
          <TrafficCard t={t} />
        </>
      )}
    </Stack>
  );
}
