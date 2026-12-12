"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Alert, Badge, ErrorState, Row, SkeletonRows, Stack } from "@/components/ui.tsx";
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
  // Version reloaded after a 412. The notice stays until the next save moves the version on.
  const [staleAt, setStaleAt] = useState<number | null>(null);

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
          {staleAt !== null && staleAt === (data?.version ?? 0) ? (
            <Alert tone="info">
              Someone else saved the store while you were editing. The form now shows their version.
              Make your change again.
            </Alert>
          ) : null}
          <SettingsCard
            key={String(data?.version ?? "new")}
            t={t}
            site={data}
            onStale={setStaleAt}
          />
          <DomainCard
            key={`d-${String(data?.version ?? "new")}`}
            t={t}
            site={data}
            onStale={setStaleAt}
          />
          <TrafficCard t={t} />
        </>
      )}
    </Stack>
  );
}
