import { formatMoney } from "../pdf.ts";

import { orderRef, quoteRef } from "./shared.ts";

import type { DocsPort } from "../port.ts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext } from "@wise-biz/module-kit";

export type MessageKind =
  "quote_sent" | "order_confirmed" | "order_ready" | "order_completed" | "order_cancelled";

/** What a status change knows about its document. Business facts only: never the customer's name or contact. */
export interface MessageSubject {
  readonly kind: MessageKind;
  readonly orderId?: string;
  readonly quoteId?: string;
  readonly customerId: string | null;
  readonly branchId: string;
  readonly no: number;
  readonly currency: string;
  readonly totalMinor: number;
  readonly fulfilment?: "pickup" | "delivery";
  readonly validUntil?: string;
}

/** Subject and body for one message. Pure, so the wording is tested without a database. */
export function composeMessage(
  s: MessageSubject,
  head: { readonly businessName: string; readonly branchName: string | null },
): { subject: string; body: string } {
  const from =
    head.branchName === null ? head.businessName : `${head.businessName}, ${head.branchName}`;
  const total = formatMoney(s.totalMinor, s.currency);
  const ref = s.kind === "quote_sent" ? quoteRef(s.no) : orderRef(s.no);
  const lines: Record<MessageKind, [string, string]> = {
    quote_sent: [
      `Your quote ${ref} from ${head.businessName}`,
      `Quote ${ref} for ${total} is ready.${s.validUntil === undefined ? "" : ` Prices hold until ${s.validUntil}.`}`,
    ],
    order_confirmed: [
      `Order ${ref} confirmed`,
      `We have confirmed your order ${ref} (${total}) and set the items aside for you.`,
    ],
    order_ready: [
      `Order ${ref} is ready`,
      s.fulfilment === "delivery"
        ? `Your order ${ref} is ready and will be on its way soon.`
        : `Your order ${ref} is ready for pickup.`,
    ],
    order_completed: [
      `Order ${ref} completed`,
      `Your order ${ref} (${total}) is complete. Thank you.`,
    ],
    order_cancelled: [
      `Order ${ref} cancelled`,
      `Your order ${ref} was cancelled. Contact us if this is unexpected.`,
    ],
  };
  const [subject, text] = lines[s.kind];
  return { subject, body: `${text}\n\n${from}` };
}

/**
 * Queues one customer email in the caller's transaction, so it exists only if the status change commits.
 * No customer on the document means no message.
 */
export async function enqueueMessage(
  tx: TxHandle,
  ctx: CommandContext,
  docs: Pick<DocsPort, "letterhead">,
  s: MessageSubject,
): Promise<void> {
  if (s.customerId === null) return;
  const tenantId = ctx.tenant.tenantId;
  const m = composeMessage(s, await docs.letterhead(tx, tenantId, s.branchId));
  await tx.query(
    `insert into orders.customer_messages (tenant_id, id, kind, order_id, quote_id, customer_id, subject, body, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      tenantId,
      ctx.ids.uuidv7(),
      s.kind,
      s.orderId ?? null,
      s.quoteId ?? null,
      s.customerId,
      m.subject.slice(0, 300),
      m.body.slice(0, 4000),
      ctx.now,
    ],
  );
}
