"use client";

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { ConfirmAction } from "@/components/confirm-action.tsx";
import {
  Alert,
  Button,
  Card,
  Empty,
  ErrorState,
  Row,
  SkeletonRows,
  Stack,
} from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { clientGuides } from "@/lib/mcp.ts";
import { STALE } from "@/lib/queries.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./mcp.module.css";

import type { ClientGuide } from "@/lib/mcp.ts";

interface Grant {
  readonly id: string;
  /** Chosen by the client itself when it registered. */
  readonly clientName: string | null;
  readonly userName: string;
  readonly mine: boolean;
  readonly createdAt: string;
  /** When the client last got a token (it does so at least every 10 minutes while in use). */
  readonly lastUsedAt: string | null;
}

interface GrantPage {
  readonly grants: readonly Grant[];
  readonly nextCursor: string | null;
}

const nameOf = (g: Grant): string => {
  const name = g.clientName?.trim() ?? "";
  return name === "" ? "Unnamed client" : name;
};
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function Guide({ guide }: { readonly guide: ClientGuide }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  return (
    <Card>
      <Stack>
        <h3>{guide.name}</h3>
        <ol className={s.steps}>
          {guide.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <pre className={s.code} role="group" aria-label={guide.snippetLabel}>
          <code>{guide.snippet}</code>
        </pre>
        <Row>
          <Button
            variant="secondary"
            aria-label={`Copy for ${guide.name}`}
            onClick={() => {
              navigator.clipboard.writeText(guide.snippet).then(
                () => {
                  setCopied("yes");
                },
                () => {
                  setCopied("no");
                },
              );
            }}
          >
            Copy
          </Button>
          <span role="status">
            {copied === "yes" ? "Copied." : copied === "no" ? "Select the text and copy it." : ""}
          </span>
        </Row>
      </Stack>
    </Card>
  );
}

function Connected() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const queryClient = useQueryClient();
  const key = [t, "mcp-grants"] as const;
  const grants = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam, signal }) =>
      api<GrantPage>("GET", `/v1/mcp-grants${pageParam === "" ? "" : `?after=${pageParam}`}`, {
        signal,
      }),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: STALE.live,
  });
  const [revoking, setRevoking] = useState<Grant | null>(null);
  const [done, setDone] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const rows = grants.data?.pages.flatMap((p) => p.grants) ?? [];
  // The revoked row's button is gone: move focus here once the dialog has left the page.
  useEffect(() => {
    if (revoking === null && done !== "") heading.current?.focus();
  }, [revoking, done]);
  return (
    <Stack>
      <h2 ref={heading} tabIndex={-1}>
        Connected clients
      </h2>
      <p role="status" className={s.help}>
        {done}
      </p>
      {grants.isPending ? (
        <SkeletonRows rows={2} label="Loading connected clients" />
      ) : grants.data === undefined ? (
        <ErrorState error={grants.error} onRetry={() => void grants.refetch()} />
      ) : rows.length === 0 ? (
        <Empty title="Nothing is connected">
          Set up a client above. It appears here once you sign in from it.
        </Empty>
      ) : (
        <ul className={s.grants}>
          {rows.map((g) => (
            <li key={g.id}>
              <Card>
                <Row spread>
                  <div className={s.grant}>
                    <h3>{nameOf(g)}</h3>
                    <p className="muted">
                      {g.mine ? "Connected by you" : `Connected by ${g.userName}`} on{" "}
                      <time dateTime={g.createdAt}>{day.format(new Date(g.createdAt))}</time>
                    </p>
                    <p className="muted">
                      {g.lastUsedAt === null ? (
                        "Last use not recorded"
                      ) : (
                        <>
                          Last used{" "}
                          <time dateTime={g.lastUsedAt}>{day.format(new Date(g.lastUsedAt))}</time>
                        </>
                      )}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    aria-label={`Revoke ${nameOf(g)}, ${g.mine ? "yours" : g.userName}`}
                    onClick={() => {
                      setDone("");
                      setRevoking(g);
                    }}
                  >
                    Revoke
                  </Button>
                </Row>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {grants.hasNextPage ? (
        <Button
          variant="ghost"
          busy={grants.isFetchingNextPage}
          onClick={() => void grants.fetchNextPage()}
        >
          Show more
        </Button>
      ) : null}
      {revoking === null ? null : (
        <ConfirmAction
          title={`Revoke ${nameOf(revoking)}?`}
          confirmLabel="Revoke access"
          danger
          run={async (idempotencyKey) => {
            await api("POST", "/v1/mcp-grants/revoke", {
              idempotencyKey,
              body: { grantId: revoking.id },
            });
            setDone(`${nameOf(revoking)} can no longer reach this business.`);
            await queryClient.invalidateQueries({ queryKey: key });
          }}
          onClose={() => {
            setRevoking(null);
          }}
        >
          <p>
            Its next request is refused. To use it again,{" "}
            {revoking.mine
              ? "connect and sign in"
              : `${revoking.userName} must connect and sign in`}{" "}
            again.
          </p>
        </ConfirmAction>
      )}
    </Stack>
  );
}

export function McpSettings({ serverUrl }: { readonly serverUrl: string | null }) {
  const { tenant } = useTenant();
  return (
    <Stack>
      <h1>AI assistants (MCP)</h1>
      <p className={s.help}>
        Connect an AI assistant to {tenant.name}. It signs in as you and can do no more than your
        role allows. Client names are chosen by the app that connects, so revoke any you do not
        recognise.
      </p>
      <h2>Connect a client</h2>
      {serverUrl === null ? (
        <Alert tone="info">The Store MCP server is not set up for this installation yet.</Alert>
      ) : (
        <div className={s.guides}>
          {clientGuides(serverUrl).map((g) => (
            <Guide key={g.name} guide={g} />
          ))}
        </div>
      )}
      <Connected key={tenant.tenantId} />
    </Stack>
  );
}
