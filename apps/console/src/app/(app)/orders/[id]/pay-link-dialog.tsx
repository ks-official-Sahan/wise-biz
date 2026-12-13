"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Alert, Button, Dialog, Row, TextField } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { buildPayLink, orderErrorText, ordersKeys, owedMinor, settleKey } from "@/lib/orders.ts";
import { formatPrice, priceText } from "@/lib/pricing.ts";
import { useAttemptKey } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../orders.module.css";

import type { Order } from "@/lib/orders.ts";
import type { SubmitEvent } from "react";

interface PayLink {
  readonly url: string;
  readonly amountMinor: number | null;
  readonly currency: string;
  readonly expiresAt: string;
}

/**
 * Create a link the customer opens to pay online. Nothing changes on the order until the gateway confirms the
 * payment, so the dialog only creates and shows the link.
 */
export function PayLinkDialog({
  order,
  onClose,
}: {
  readonly order: Order;
  readonly onClose: () => void;
}) {
  const keyFor = useAttemptKey();
  const qc = useQueryClient();
  const { tenant } = useTenant();
  const owed = owedMinor(order);
  const [amount, setAmount] = useState(priceText(owed, order.currency));
  const [amountError, setAmountError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<PayLink | null>(null);
  const [copyNote, setCopyNote] = useState("");

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (busy) return;
    const built = buildPayLink(order.id, amount, order.currency, owed);
    if (!built.ok) {
      setAmountError(built.message);
      return;
    }
    setAmountError(undefined);
    setBusy(true);
    setError(null);
    try {
      setLink(
        await api<PayLink>("POST", "/v1/payments/links", {
          body: built.body,
          idempotencyKey: keyFor(JSON.stringify(built.body)),
        }),
      );
      void qc.invalidateQueries({ queryKey: ordersKeys.payLinks(tenant.tenantId, order.id) });
    } catch (err) {
      settleKey(keyFor, err);
      setError(orderErrorText(err, "Could not create the pay link. Try again."));
    } finally {
      setBusy(false);
    }
  }

  if (link !== null)
    return (
      <Dialog open title={`Pay link for ${order.orderRef}`} onClose={onClose}>
        <div className={s.form}>
          <TextField
            label="Link"
            readOnly
            // The view swap unmounts the focused submit button; land on the link so it is selected for copying.
            autoFocus
            value={link.url}
            help={`${formatPrice(link.amountMinor ?? owed, link.currency)}. Works until ${new Date(link.expiresAt).toLocaleString()}.`}
            onFocus={(e) => {
              e.currentTarget.select();
            }}
          />
          <p role="status">{copyNote}</p>
          <Row spread>
            <Button variant="ghost" onClick={onClose}>
              Done
            </Button>
            <Button
              onClick={() => {
                navigator.clipboard.writeText(link.url).then(
                  () => {
                    setCopyNote("Copied.");
                  },
                  () => {
                    setCopyNote("Could not copy. Select the link and copy it by hand.");
                  },
                );
              }}
            >
              Copy link
            </Button>
          </Row>
        </div>
      </Dialog>
    );

  return (
    <Dialog open title={`Send pay link for ${order.orderRef}`} onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          void submit(e);
        }}
      >
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
        <TextField
          label={`Amount (${order.currency})`}
          inputMode="decimal"
          help={`Still owed ${formatPrice(owed, order.currency)}. Lower it for a part payment.`}
          value={amount}
          error={amountError}
          onChange={(e) => {
            setAmount(e.target.value);
          }}
        />
        <Row spread>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" busy={busy}>
            Create pay link
          </Button>
        </Row>
      </form>
    </Dialog>
  );
}
