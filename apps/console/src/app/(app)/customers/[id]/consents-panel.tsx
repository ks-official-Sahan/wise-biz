"use client";

import { useQueryClient } from "@tanstack/react-query";

import { Alert, Button, Card, Row, Stack, styles } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import {
  CONSENT_LABEL,
  CONSENT_PURPOSES,
  consentStateText,
  currentConsent,
  customerKeys,
  type ConsentPurpose,
  type CustomerConsent,
} from "@/lib/customers.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../customers.module.css";

/** Records a decision per purpose. Consent is append-only: each click adds a record, the newest one is current. */
export function ConsentsPanel({
  customerId,
  consents,
}: {
  readonly customerId: string;
  readonly consents: readonly CustomerConsent[];
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();

  const record = useCommand<{ purpose: ConsentPurpose; granted: boolean }>(async (arg, key) => {
    await api("POST", `/v1/customers/${encodeURIComponent(customerId)}/consents`, {
      body: { purpose: arg.purpose, granted: arg.granted, source: "console" },
      idempotencyKey: key,
    });
    await qc.invalidateQueries({ queryKey: customerKeys.all(t) });
  });

  return (
    <Card>
      <Stack>
        <h2>Consent</h2>
        <p className={styles.muted}>Each decision is kept. Withdrawing consent is a record too.</p>
        {record.error === null ? null : <Alert tone="danger">{record.error}</Alert>}
        <ul className={s.list} aria-label="Consent decisions">
          {CONSENT_PURPOSES.map((p) => {
            const cur = currentConsent(consents, p);
            return (
              <li key={p} className={s.item}>
                <Row spread>
                  <span>
                    {CONSENT_LABEL[p]}: <strong>{consentStateText(cur?.granted)}</strong>
                    {cur === undefined ? null : (
                      <span className={styles.muted}> · {cur.recordedAt.slice(0, 10)}</span>
                    )}
                  </span>
                  <div className={s.actions}>
                    <Button
                      variant="secondary"
                      aria-label={`Record granted for ${CONSENT_LABEL[p]}`}
                      disabled={cur?.granted === true}
                      busy={record.busy}
                      onClick={() => {
                        void record.submit({ purpose: p, granted: true });
                      }}
                    >
                      Record granted
                    </Button>
                    <Button
                      variant="secondary"
                      aria-label={`Record not granted for ${CONSENT_LABEL[p]}`}
                      disabled={cur?.granted === false}
                      busy={record.busy}
                      onClick={() => {
                        void record.submit({ purpose: p, granted: false });
                      }}
                    >
                      Record not granted
                    </Button>
                  </div>
                </Row>
              </li>
            );
          })}
        </ul>
      </Stack>
    </Card>
  );
}
