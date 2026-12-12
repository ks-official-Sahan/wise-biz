"use client";

import { uuidv7 } from "@wise-biz/ids";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Suspense, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { Alert, Button, Card, Stack } from "@/components/ui.tsx";
import { ApiError, api } from "@/lib/api.ts";
import { useSession } from "@/lib/session.ts";

import s from "../../(auth)/auth.module.css";

import own from "./accept.module.css";

interface InviteParams {
  readonly tenantId: string;
  readonly inviteId: string;
  readonly token: string;
}

/** Parses "#t=…&i=…&k=…". The link carries them in the fragment, so they never reach a server log. */
function parseInvite(hash: string): InviteParams | null {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const t = p.get("t");
  const i = p.get("i");
  const k = p.get("k");
  return t !== null && i !== null && k !== null ? { tenantId: t, inviteId: i, token: k } : null;
}

const subscribeNothing = (): (() => void) => () => undefined;
const readNothing = (): undefined => undefined;
let remembered: { hash: string; invite: InviteParams | null } | undefined;
/** The invite in the URL fragment, remembered after the first read (the fragment is stripped from the address bar). */
function readInvite(): InviteParams | null {
  const hash = window.location.hash;
  if (hash !== "" && remembered?.hash !== hash) remembered = { hash, invite: parseInvite(hash) };
  return (remembered ??= { hash: "", invite: null }).invite;
}

function AcceptInvite() {
  const router = useRouter();
  const session = useSession();
  // undefined only on the server render and the hydration render, where there is no fragment to look at.
  const invite = useSyncExternalStore(subscribeNothing, readInvite, readNothing);
  const [state, setState] = useState<"ready" | "busy" | "error">("ready");
  const [error, setError] = useState<string | null>(null);
  // One key per page visit: a retry after a lost response replays the acceptance instead of a 409 "already a member".
  const acceptKey = useMemo(() => uuidv7(), []);

  // The token must not stay in the URL (history, screenshots, Referer). It is read (and remembered) by `readInvite`
  // during render, before this effect can run, so stripping it cannot lose it.
  useEffect(() => {
    if (window.location.hash !== "" || window.location.search !== "")
      window.history.replaceState(null, "", "/invite/accept");
  }, []);

  if (invite === undefined) return null;
  if (invite === null) {
    return <Alert tone="danger">This invite link is incomplete. Ask for a new invite.</Alert>;
  }
  if (!session.isPending && session.data === null) {
    return (
      <Card>
        <Stack>
          <h1>Join the business</h1>
          <p>
            Sign in or create an account with the email address the invite was sent to, then open
            the link again.
          </p>
          <Row>
            <Link href="/sign-in">Sign in</Link> <Link href="/sign-up">Create account</Link>
          </Row>
        </Stack>
      </Card>
    );
  }

  return (
    <Card>
      <Stack>
        <h1>Join the business</h1>
        <p>You were invited to work in a business on wise-biz.</p>
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
        <Button
          busy={state === "busy"}
          className={s.full}
          onClick={() => {
            setState("busy");
            void api("POST", "/v1/tenancy/invites/accept", {
              body: invite,
              idempotencyKey: acceptKey,
            })
              .then(() => {
                router.replace("/");
              })
              .catch((err: unknown) => {
                setState("error");
                setError(
                  err instanceof ApiError && err.status === 404
                    ? "This invite is not valid for your account. It may have expired, been revoked, or been sent to another email."
                    : "Could not accept the invite. Try again.",
                );
              });
          }}
        >
          Accept invite
        </Button>
      </Stack>
    </Card>
  );
}

function Row({ children }: { readonly children: React.ReactNode }) {
  return <div className={own.row}>{children}</div>;
}

export default function InviteAcceptPage() {
  return (
    <main className={s.shell}>
      <div className={s.panel}>
        <Suspense>
          <AcceptInvite />
        </Suspense>
      </div>
    </main>
  );
}
