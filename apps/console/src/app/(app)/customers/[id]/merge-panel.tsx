"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { ConfirmAction } from "@/components/confirm-action.tsx";
import { Alert, Badge, Button, Card, Empty, Row, Stack, styles } from "@/components/ui.tsx";
import { api, isNotFound } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import {
  contactText,
  customerKeys,
  mergeRequest,
  useCustomer,
  type CustomerProfile,
} from "@/lib/customers.ts";
import { useReturnFocus } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../customers.module.css";

/** Shown when the server flagged this customer as a possible duplicate of another one. */
export function MergePanel({
  customer,
  otherId,
  groupName,
}: {
  readonly customer: CustomerProfile;
  readonly otherId: string;
  readonly groupName: ReadonlyMap<string, string>;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const router = useRouter();
  const other = useCustomer(t, otherId);
  const [keep, setKeep] = useState<"this" | "other">("this");
  const [merging, setMerging] = useState(false);
  const focus = useReturnFocus();
  const refresh = () => qc.invalidateQueries({ queryKey: customerKeys.all(t) });

  const dismiss = useCommand<null>(async (_, key) => {
    await api("POST", `/v1/customers/${encodeURIComponent(customer.id)}/duplicate/dismiss`, {
      body: {},
      idempotencyKey: key,
    });
    await refresh();
  });

  const merge = (key: string): Promise<unknown> => {
    const req = mergeRequest(customer.id, otherId, keep);
    return api<{ intoId: string }>(
      "POST",
      `/v1/customers/${encodeURIComponent(req.sourceId)}/merge`,
      { body: { intoId: req.intoId }, idempotencyKey: key },
    ).then(async (res) => {
      await refresh();
      if (res.intoId !== customer.id) router.replace(`/customers/${res.intoId}`);
    });
  };

  const ready = other.data !== undefined;

  return (
    <Card>
      <Stack>
        <Row spread>
          <h2>Possible duplicate</h2>
          <Badge tone="warning">Needs a decision</Badge>
        </Row>
        <p className={styles.muted}>
          This record may be the same person as another one. Merging moves addresses across and
          fills empty contact details; the other record is kept as a merged tombstone.
        </p>
        {other.isError && isNotFound(other.error) ? (
          <Empty title="The other record is no longer available">
            Dismiss the flag if these are different people.
          </Empty>
        ) : null}
        {other.isError && !isNotFound(other.error) ? (
          <Alert tone="danger">Could not load the other record. Try again.</Alert>
        ) : null}

        {other.data === undefined ? null : (
          <div className={s.compare}>
            <SideBySide label="This customer" c={customer} groupName={groupName} />
            <SideBySide label="Other customer" c={other.data} groupName={groupName} />
          </div>
        )}

        {other.data === undefined ? null : (
          <fieldset className={s.form}>
            <legend>Keep which record?</legend>
            <label>
              <input
                type="radio"
                name="keep"
                value="this"
                checked={keep === "this"}
                onChange={() => {
                  setKeep("this");
                }}
              />{" "}
              Keep this customer
            </label>
            <label>
              <input
                type="radio"
                name="keep"
                value="other"
                checked={keep === "other"}
                onChange={() => {
                  setKeep("other");
                }}
              />{" "}
              Keep the other customer
            </label>
          </fieldset>
        )}

        {dismiss.error === null ? null : <Alert tone="danger">{dismiss.error}</Alert>}
        <Row spread>
          <Button
            variant="secondary"
            busy={dismiss.busy}
            onClick={() => {
              void dismiss.submit(null);
            }}
          >
            Not a duplicate
          </Button>
          {ready ? (
            <Button
              onClick={(e) => {
                focus.remember(e.currentTarget);
                setMerging(true);
              }}
            >
              Merge records
            </Button>
          ) : null}
        </Row>
      </Stack>

      {merging && other.data !== undefined ? (
        <ConfirmAction
          title="Merge these customers?"
          confirmLabel="Merge"
          danger
          onClose={() => {
            setMerging(false);
            focus.restore();
          }}
          run={merge}
        >
          <p>
            {keep === "this"
              ? `"${other.data.displayName}" merges into this customer.`
              : `"${customer.displayName}" merges into the other customer.`}{" "}
            The merged record cannot be restored from this screen.
          </p>
        </ConfirmAction>
      ) : null}
    </Card>
  );
}

function SideBySide({
  label,
  c,
  groupName,
}: {
  readonly label: string;
  readonly c: CustomerProfile;
  readonly groupName: ReadonlyMap<string, string>;
}) {
  return (
    <section aria-label={label}>
      <h3>{label}</h3>
      <dl className={styles.muted}>
        <dt>Name</dt>
        <dd>{c.displayName}</dd>
        <dt>Group</dt>
        <dd>{c.groupId === null ? "No group" : (groupName.get(c.groupId) ?? "Group")}</dd>
        <dt>Contact</dt>
        <dd>{contactText(c)}</dd>
        <dt>Phone</dt>
        <dd>{c.phone ?? "None"}</dd>
        <dt>Email</dt>
        <dd>{c.email ?? "None"}</dd>
        <dt>Addresses</dt>
        <dd>{String(c.addresses.length)}</dd>
        <dt>Created</dt>
        <dd>{c.createdAt.slice(0, 10)}</dd>
      </dl>
    </section>
  );
}
