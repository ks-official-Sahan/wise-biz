"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Alert, Button, Dialog, Card, Row, Stack, TextField, styles } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import { customerKeys, eraseConfirmed, type CustomerProfile } from "@/lib/customers.ts";
import { useReturnFocus } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../customers.module.css";

/** Export everything held about a customer, and erase it. Both are audited on the server. */
export function PrivacyPanel({
  customerId,
  customerName,
}: {
  readonly customerId: string;
  readonly customerName: string;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const router = useRouter();
  const [erasing, setErasing] = useState(false);
  const [typed, setTyped] = useState("");
  const focus = useReturnFocus();

  const exportData = useCommand<null>(async (_, key) => {
    const profile = await api<CustomerProfile>(
      "POST",
      `/v1/customers/${encodeURIComponent(customerId)}/export`,
      { body: {}, idempotencyKey: key },
    );
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(profile, null, 2)], { type: "application/json" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `customer-${customerId}.json`;
    a.click();
    // Revoke after the browser has started the download.
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
  });

  const erase = useCommand<null>(async (_, key) => {
    if (!eraseConfirmed(typed)) throw new Error("Type ERASE to confirm.");
    await api("POST", `/v1/customers/${encodeURIComponent(customerId)}/erase`, {
      body: {},
      idempotencyKey: key,
    });
    await qc.invalidateQueries({ queryKey: customerKeys.all(t) });
    router.replace("/customers");
  });

  return (
    <Card>
      <Stack>
        <h2>Privacy</h2>
        <p className={styles.muted}>
          Export gives a JSON copy of everything held about this customer. Erase removes their
          personal details; consent records stay.
        </p>
        {exportData.error === null ? null : <Alert tone="danger">{exportData.error}</Alert>}
        <Row spread>
          <Button
            variant="secondary"
            busy={exportData.busy}
            onClick={() => {
              void exportData.submit(null);
            }}
          >
            Export JSON
          </Button>
          <Button
            variant="danger"
            onClick={(e) => {
              focus.remember(e.currentTarget);
              setTyped("");
              setErasing(true);
            }}
          >
            Erase personal data
          </Button>
        </Row>
      </Stack>

      {erasing ? (
        <Dialog
          open
          title="Erase this customer?"
          onClose={() => {
            setErasing(false);
            focus.restore();
          }}
        >
          <form
            className={s.form}
            onSubmit={(e) => {
              e.preventDefault();
              if (eraseConfirmed(typed)) void erase.submit(null);
            }}
          >
            <Stack>
              <p>
                This removes the name, phone, email, note and addresses of {customerName}. It cannot
                be undone. Consent records stay.
              </p>
              {erase.error === null ? null : <Alert tone="danger">{erase.error}</Alert>}
              <TextField
                label="Type ERASE to confirm"
                autoComplete="off"
                value={typed}
                onChange={(e) => {
                  setTyped(e.target.value);
                }}
              />
              <Row spread>
                <Button
                  variant="ghost"
                  disabled={erase.busy}
                  onClick={() => {
                    setErasing(false);
                    focus.restore();
                  }}
                >
                  Keep it as it is
                </Button>
                <Button
                  variant="danger"
                  type="submit"
                  disabled={!eraseConfirmed(typed)}
                  busy={erase.busy}
                >
                  Erase personal data
                </Button>
              </Row>
            </Stack>
          </form>
        </Dialog>
      ) : null}
    </Card>
  );
}
