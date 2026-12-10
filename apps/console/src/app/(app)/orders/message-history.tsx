"use client";

import { Badge, ErrorState, SkeletonRows, styles } from "@/components/ui.tsx";
import { useMessages } from "@/lib/orders.ts";

import type { MessageStatus } from "@/lib/orders.ts";

const STATUS_LABEL: Readonly<Record<MessageStatus, string>> = {
  pending: "Queued",
  sending: "Sending",
  sent: "Sent",
  failed: "Failed",
  skipped: "Skipped",
};

const STATUS_TONE: Readonly<Record<MessageStatus, "neutral" | "accent" | "warning">> = {
  pending: "neutral",
  sending: "neutral",
  sent: "accent",
  failed: "warning",
  skipped: "neutral",
};

/** Customer emails queued for one order or quote. Read-only; the sender worker owns status. */
export function MessageHistory({
  t,
  doc,
  id,
  docRef,
}: {
  readonly t: string;
  readonly doc: "order" | "quote";
  readonly id: string;
  readonly docRef: string;
}) {
  const q = useMessages(t, doc, id);
  return (
    <>
      <h2>Customer messages</h2>
      {q.isPending ? (
        <SkeletonRows rows={2} label="Loading customer messages" />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : q.data.items.length === 0 ? (
        <p className={styles.muted}>No customer messages yet.</p>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">Customer messages for {docRef}</caption>
            <thead>
              <tr>
                <th scope="col">Queued</th>
                <th scope="col">Message</th>
                <th scope="col">Status</th>
                <th scope="col">Sent</th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((msg) => (
                <tr key={msg.id}>
                  <td>{new Date(msg.createdAt).toLocaleString()}</td>
                  <th scope="row">{msg.subject}</th>
                  <td>
                    <Badge tone={STATUS_TONE[msg.status]}>{STATUS_LABEL[msg.status]}</Badge>
                  </td>
                  <td>{msg.sentAt === null ? "—" : new Date(msg.sentAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
