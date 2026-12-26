"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

import { Alert, Button, Card, SkeletonRows, Stack } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { loadAuth } from "@/lib/auth-lazy.ts";
import { RESTART, signInHref } from "@/lib/oauth.ts";
import { safeNext } from "@/lib/safe-next.ts";
import { useSession } from "@/lib/session.ts";

import s from "../../../(auth)/auth.module.css";
import c from "../../connect.module.css";

const PATH = "/connect/platform/passkey";

/** What the API's enrolment rule adds to the library's error (ADR 0055). */
interface EnrolmentError {
  readonly code?: string;
  readonly sessionId?: string;
}

/** Passkey step of the platform MCP sign-in and of the platform console, and where a platform admin adds a passkey (ADR 0055). */
function PasskeyStep() {
  const params = useSearchParams();
  const session = useSession();
  const [busy, setBusy] = useState<"sign-in" | "add" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState(false);
  const [permitFor, setPermitFor] = useState<string | null>(null);

  if (session.isPending) return <SkeletonRows rows={3} label="Loading" />;

  async function signIn(): Promise<void> {
    setBusy("sign-in");
    setError(null);
    try {
      const res = await (await loadAuth()).signIn.passkey();
      if (res.error) {
        setError("Passkey sign-in did not complete. Try again.");
        setBusy(null);
        return;
      }
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
      setBusy(null);
      return;
    }
    // The passkey made a new session: a permit asked for the old one is no use now.
    setPermitFor(null);
    try {
      await session.refetch();
      // Not part of an MCP sign-in: back to the platform console page that asked. A full load, so nothing cached from
      // before the sign-in is shown.
      if (!params.has("sig")) {
        window.location.assign(safeNext(params.get("next")));
        return;
      }
      const next = await api<{ url: string }>("POST", "/v1/platform-auth/oauth2/continue", {
        body: { postLogin: true, oauth_query: window.location.search.slice(1) },
      });
      window.location.assign(next.url);
    } catch {
      setError(RESTART);
      setBusy(null);
    }
  }

  async function add(): Promise<void> {
    setBusy("add");
    setError(null);
    setAdded(false);
    try {
      const res = await (await loadAuth()).passkey.addPasskey();
      const refusal = res.error as EnrolmentError | null;
      const permitNeeded = refusal?.code === "PASSKEY_PERMIT_REQUIRED";
      setPermitFor(permitNeeded ? (refusal.sessionId ?? null) : null);
      if (refusal === null) setAdded(true);
      else if (refusal.code === "SESSION_NOT_FRESH")
        setError("You signed in too long ago to add a passkey. Sign in with your password again.");
      else if (!permitNeeded) setError("The passkey was not added. Try again.");
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  }

  // The raw query: rebuilding it from `params` could change the bytes the API signed.
  const password = (
    <Link href={signInHref(PATH, window.location.search)}>Sign in with your password</Link>
  );

  return (
    <Card>
      <Stack>
        <h1>Confirm with your passkey</h1>
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
        {added ? <Alert tone="success">Passkey added. Now sign in with it.</Alert> : null}
        <p>Platform access needs a passkey sign-in from the last 60 minutes.</p>
        <Button
          className={s.full}
          busy={busy === "sign-in"}
          disabled={busy !== null}
          onClick={() => void signIn()}
        >
          Sign in with a passkey
        </Button>
        <h2>No passkey yet?</h2>
        {session.data === null ? (
          <p>{password} first, then add one here.</p>
        ) : (
          <>
            <p>
              Signed in as {session.data.user.email}. Not you, or signed in too long ago? {password}
              .
            </p>
            {permitFor === null ? null : (
              <Alert tone="info">
                <p>
                  You need a permit from an operator. Read them this session ID over a channel you
                  both trust, stay signed in here, and add the passkey within 15 minutes of getting
                  the permit.
                </p>
                <dl className={c.facts}>
                  <dt>Session ID</dt>
                  <dd>{permitFor}</dd>
                </dl>
              </Alert>
            )}
            <Button
              variant="secondary"
              className={s.full}
              busy={busy === "add"}
              disabled={busy !== null}
              onClick={() => void add()}
            >
              Add a passkey
            </Button>
          </>
        )}
      </Stack>
    </Card>
  );
}

export default function PlatformPasskeyPage() {
  return (
    <Suspense>
      <PasskeyStep />
    </Suspense>
  );
}
