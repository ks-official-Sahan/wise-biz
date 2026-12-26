"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { Alert, Button, Card, SkeletonRows, Stack } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { redirectDestination, RESTART } from "@/lib/oauth.ts";
import { useSession } from "@/lib/session.ts";

import c from "../../connect.module.css";

/** Consent of the platform MCP's one client (ADR 0055). Asked on every authorization. */
function PlatformConsent() {
  const params = useSearchParams();
  const router = useRouter();
  const session = useSession();
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [failed, setFailed] = useState(false);
  const signedOut = !session.isPending && session.data === null;

  useEffect(() => {
    if (signedOut) router.replace(`/connect/platform/passkey${window.location.search}`);
  }, [signedOut, router]);

  if (!params.has("sig")) return <Alert tone="danger">{RESTART}</Alert>;
  if (session.data === null) return <SkeletonRows rows={3} label="Loading" />;
  const destination = redirectDestination(params.get("redirect_uri"));

  async function answer(accept: boolean): Promise<void> {
    if (busy !== null) return;
    setBusy(accept ? "allow" : "deny");
    setFailed(false);
    try {
      const next = await api<{ url: string }>("POST", "/v1/platform-auth/oauth2/consent", {
        body: { accept, oauth_query: window.location.search.slice(1) },
      });
      window.location.assign(next.url);
    } catch {
      setFailed(true);
      setBusy(null);
    }
  }

  return (
    <Card>
      <Stack>
        <h1>Allow platform access?</h1>
        {failed ? <Alert tone="danger">{RESTART}</Alert> : null}
        <dl className={c.facts}>
          <dt>Your account</dt>
          <dd>{session.data.user.email}</dd>
          {destination === null ? null : (
            <>
              <dt>Your answer is sent to</dt>
              <dd>{destination}</dd>
            </>
          )}
        </dl>
        <h2>What it can do</h2>
        <p>
          Your AI client will be able to use the platform tools as you, for every business on the
          platform. Access ends 60 minutes after your passkey sign-in, or when you sign out.
        </p>
        <Alert tone="info">If you did not start this connection yourself, choose Deny.</Alert>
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

export default function PlatformConsentPage() {
  return (
    <Suspense>
      <PlatformConsent />
    </Suspense>
  );
}
