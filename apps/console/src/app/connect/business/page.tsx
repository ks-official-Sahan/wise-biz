"use client";

import Link from "next/link";
import { Suspense, useState } from "react";

import { Alert, Button, Card, SkeletonRows, Stack } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";

import s from "../../(auth)/auth.module.css";
import c from "../connect.module.css";
import { useConnect } from "../use-connect.ts";

function Picker() {
  const { params, router, session, tenants } = useConnect("/connect/business");
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  if (tenants.isError)
    return <Alert tone="danger">Could not load your businesses. Reload the page.</Alert>;
  if (session.data === null || tenants.data === undefined)
    return <SkeletonRows rows={3} label="Loading" />;
  const list = tenants.data.tenants;
  const active = list.find((t) => t.tenantId === session.data?.session.activeTenantId);
  const tenantId = chosen ?? (active ?? list[0])?.tenantId;

  async function submit(e: React.SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (busy || tenantId === undefined) return;
    setBusy(true);
    setFailed(false);
    try {
      await api("POST", "/v1/tenancy/switch", { body: { tenantId } });
      // Opened without a signed request (a bookmark): the switch is all there is to do.
      if (!params.has("sig")) {
        router.push("/");
        return;
      }
      const next = await api<{ url: string }>("POST", "/v1/auth/oauth2/continue", {
        body: { postLogin: true, oauth_query: window.location.search.slice(1) },
      });
      window.location.assign(next.url);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <Card>
      <Stack>
        <h1>Choose a business</h1>
        {failed ? (
          <Alert tone="danger">
            That did not work. Start the connection again from your AI client.
          </Alert>
        ) : null}
        {list.length === 0 ? (
          <p>
            You have no business to connect yet. <Link href="/setup">Set one up</Link>.
          </p>
        ) : (
          <form onSubmit={(e) => void submit(e)} className={s.form}>
            <fieldset className={c.choices}>
              <legend>The connection will reach this business only.</legend>
              {list.map((t) => (
                <label key={t.tenantId} className={c.choice}>
                  <input
                    type="radio"
                    name="business"
                    value={t.tenantId}
                    checked={t.tenantId === tenantId}
                    onChange={() => {
                      setChosen(t.tenantId);
                    }}
                  />
                  {t.name}
                </label>
              ))}
            </fieldset>
            <Button type="submit" busy={busy} className={s.full}>
              Continue
            </Button>
          </form>
        )}
      </Stack>
    </Card>
  );
}

export default function ConnectBusinessPage() {
  return (
    <Suspense>
      <Picker />
    </Suspense>
  );
}
