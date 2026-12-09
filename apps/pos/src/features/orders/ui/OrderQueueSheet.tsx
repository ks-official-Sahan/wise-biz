import { money, format as formatMoney } from "@wise-biz/money";
import { Button, ListRow, Sheet, Text, createStyles } from "@wise-biz/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";

import { STATUS_LABEL, afterStep, nextAction } from "../model/orders.ts";

import type { NextAction, OrdersPort, QueueOrder, QueueReason } from "../model/orders.ts";

const useStyles = createStyles((t) => ({
  body: { padding: t.space[4], gap: t.space[3] },
  row: { gap: t.space[1] },
}));

const QUEUE_MESSAGE: Record<QueueReason, string> = {
  offline:
    "You are offline. The order queue loads when the terminal reconnects. Sales keep working.",
  forbidden: "This operator cannot fulfil orders on this terminal.",
  limited: "Too many requests from this terminal. Wait a minute and try again.",
  error: "The order queue did not load. Try again.",
};

const FULFILMENT_LABEL = { pickup: "Pickup", delivery: "Delivery" } as const;

type Status = "loading" | "ready" | QueueReason;

export interface OrderQueueSheetProps {
  readonly visible: boolean;
  readonly orders: OrdersPort;
  /** The operator on the terminal; empty when none (the actions then stay off). */
  readonly operatorId: string;
  /** Whether this operator may move orders on (`orders:fulfil`). The server checks again. */
  readonly canFulfil: boolean;
  readonly locale: string;
  readonly onChanged: (message: string) => void;
  readonly onClose: () => void;
}

/**
 * Open orders of this branch, one primary action per row (the next step only). Loads online when opened; an action is a
 * queued command, so it works offline and syncs later. Status is text, never colour alone.
 */
export function OrderQueueSheet(p: OrderQueueSheetProps) {
  const s = useStyles();
  const [status, setStatus] = useState<Status>("loading");
  const [rows, setRows] = useState<readonly QueueOrder[]>([]);
  const [error, setError] = useState<string>();

  // Only the async results set state here: an open shows the last list while it reloads, and Refresh resets the status.
  const fetchQueue = useCallback(() => {
    p.orders
      .queue()
      .then((r) => {
        if (r.ok) {
          setRows(r.orders);
          setStatus("ready");
        } else setStatus(r.reason);
      })
      .catch(() => {
        setStatus("error");
      });
  }, [p.orders]);

  useEffect(() => {
    if (p.visible) fetchQueue();
  }, [p.visible, fetchQueue]);

  const refresh = () => {
    setStatus("loading");
    setError(undefined);
    fetchQueue();
  };

  // Orders with a step in flight: a fast double tap must not queue the same command twice.
  const busy = useRef(new Set<string>());

  const act = (o: QueueOrder, action: NextAction): Promise<void> => {
    if (p.operatorId === "" || !p.canFulfil || busy.current.has(o.id)) return Promise.resolve();
    const run =
      action.kind === "advance"
        ? p.orders.advance({ orderId: o.id, operatorId: p.operatorId, to: action.to })
        : action.kind === "complete"
          ? p.orders.complete({
              orderId: o.id,
              operatorId: p.operatorId,
              outcome: action.outcome,
            })
          : undefined;
    if (run === undefined) return Promise.resolve();
    busy.current.add(o.id);
    return run
      .then(() => {
        setError(undefined);
        setRows((rs) => afterStep(rs, o.id, action));
        p.onChanged(
          action.kind === "advance"
            ? `Order ${o.no} moved to ${action.to}. It syncs when online.`
            : `Order ${o.no} completed. It syncs when online.`,
        );
      })
      .catch(() => {
        setError("That step did not save. Try again.");
      })
      .finally(() => {
        busy.current.delete(o.id);
      });
  };

  return (
    <Sheet visible={p.visible} title="Order queue" onClose={p.onClose} testID="order-queue-sheet">
      <ScrollView contentContainerStyle={s.body}>
        {status === "loading" ? <Text tone="muted">Loading orders...</Text> : null}
        {status === "ready" && rows.length === 0 ? (
          <Text tone="muted">No open orders for this branch.</Text>
        ) : null}
        {status !== "loading" && status !== "ready" ? (
          <View role="alert">
            <Text tone="danger">{QUEUE_MESSAGE[status]}</Text>
          </View>
        ) : null}
        {error === undefined ? null : (
          <View role="alert">
            <Text tone="danger">{error}</Text>
          </View>
        )}
        {status === "ready"
          ? rows.map((o) => {
              const action = nextAction(o);
              const paid = o.paidMinor >= o.totalMinor ? "Paid" : "Unpaid";
              const total = formatMoney(money(o.totalMinor, o.currency), p.locale);
              return (
                <View key={o.id} style={s.row} testID={`order-row-${o.id}`}>
                  <ListRow
                    title={`Order ${o.no}${o.customerName === undefined ? "" : ` · ${o.customerName}`}`}
                    subtitle={`${STATUS_LABEL[o.status] ?? o.status} · ${FULFILMENT_LABEL[o.fulfilment]} · ${paid} · ${total}`}
                    trailing={
                      <OrderAction order={o} action={action} canFulfil={p.canFulfil} onAct={act} />
                    }
                  />
                  <Text variant="caption" tone="muted">
                    {o.lines.map((l) => `${l.qty} x ${l.name}`).join(", ")}
                  </Text>
                </View>
              );
            })
          : null}
        {status !== "loading" ? (
          <Button
            label="Refresh orders"
            variant="secondary"
            fullWidth
            onPress={refresh}
            testID="orders-refresh"
          />
        ) : null}
      </ScrollView>
    </Sheet>
  );
}

function OrderAction({
  order,
  action,
  canFulfil,
  onAct,
}: {
  readonly order: QueueOrder;
  readonly action: NextAction;
  readonly canFulfil: boolean;
  readonly onAct: (o: QueueOrder, a: NextAction) => Promise<void>;
}) {
  if (action.kind === "wait")
    return (
      <Button label="Waiting for payment" variant="secondary" disabled onPress={() => undefined} />
    );
  if (action.kind === "none") return null;
  const label =
    action.kind === "advance"
      ? `Advance to ${action.to}`
      : `Complete ${action.outcome === "delivered" ? "delivery" : "pickup"}`;
  return (
    <Button
      label={label}
      variant="primary"
      disabled={!canFulfil}
      onPress={() => onAct(order, action)}
      testID={`order-action-${order.id}`}
    />
  );
}
