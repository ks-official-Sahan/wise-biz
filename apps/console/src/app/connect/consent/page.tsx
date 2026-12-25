"use client";

import { useQuery } from "@tanstack/react-query";
import { Suspense, useState } from "react";

import { Alert, Button, Card, SkeletonRows, Stack } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { accessWarning, redirectDestination, scopeLines } from "@/lib/oauth.ts";

import c from "../connect.module.css";
import { useConnect } from "../use-connect.ts";

function Consent() {
  const { params, router, session, tenants } = useConnect("/connect/consent");
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const clientId = params.get("client_id") ?? "";
  const client = useQuery({
    enabled: session.data !== null && clientId !== "",
    queryKey: ["me", "oauth-client", clientId],
    queryFn: ({ signal }) =>
      api<{ client_name?: string }>(
        "GET",
        `/v1/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`,
        { signal },
      ),
  });

  if (clientId === "" || client.isError || tenants.isError)
    return (
      <Alert tone="danger">
        This request cannot be shown. Start the connection again from your AI client.
      </Alert>
    );
  if (session.data === null || tenants.data === undefined || client.data === undefined)
    return <SkeletonRows rows={3} label="Loading" />;

  const tenantId = session.data.session.activeTenantId;
  const business = tenants.data.tenants.find((t) => t.tenantId === tenantId);
  const picker = () => {
    router.push(`/connect/business${window.location.search}`);
  };
  if (business === undefined)
    return (
      <Card>
        <Stack>
          <h1>Choose a business first</h1>
          <Button onClick={picker}>Choose a business</Button>
        </Stack>
      </Card>
    );

  const clientName = client.data.client_name ?? "An unnamed client";
  const destination = redirectDestination(params.get("redirect_uri"));
  const warning = accessWarning(business.name);

  async function answer(accept: boolean): Promise<void> {
    if (busy !== null) return;
    setBusy(accept ? "allow" : "deny");
    setError(null);
    try {
      // The grant goes to the session's business at this moment: another tab may have switched it.
      const fresh = (await session.refetch()).data;
      if (accept && fresh?.session.activeTenantId !== tenantId) {
        setError("Your active business changed. Check the business below, then answer again.");
        setBusy(null);
        return;
      }
      const next = await api<{ url: string }>("POST", "/v1/auth/oauth2/consent", {
        body: { accept, oauth_query: window.location.search.slice(1) },
      });
      window.location.assign(next.url);
    } catch {
      setError("That did not work. Start the connection again from your AI client.");
      setBusy(null);
    }
  }

  return (
    <Card>
      <Stack>
        <h1>Allow this connection?</h1>
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
        <dl className={c.facts}>
          <dt>Client (name chosen by the client itself)</dt>
          <dd>{clientName}</dd>
          <dt>Business</dt>
          <dd>{business.name}</dd>
          {destination === null ? null : (
            <>
              <dt>Your answer is sent to</dt>
              <dd>{destination}</dd>
            </>
          )}
        </dl>
        <h2>What it can do</h2>
        <p>{warning.access}</p>
        <Alert tone="info">{warning.trust}</Alert>
        <h2>It also asks to</h2>
        <ul>
          {scopeLines(params.get("scope")).map((line) => (
            <li key={line.scope}>{line.label}</li>
          ))}
        </ul>
        {tenants.data.tenants.length > 1 ? (
          <Button variant="secondary" onClick={picker}>
            Choose a different business
          </Button>
        ) : null}
        <div className={c.actions}>
          <Button variant="secondary" busy={busy === "deny"} onClick={() => void answer(false)}>
            Deny
          </Button>
          <Button busy={busy === "allow"} onClick={() => void answer(true)}>
            Allow
          </Button>
        </div>
      </Stack>
    </Card>
  );
}

export default function ConnectConsentPage() {
  return (
    <Suspense>
      <Consent />
    </Suspense>
  );
}
