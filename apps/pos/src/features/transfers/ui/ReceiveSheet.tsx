import { Button, ListRow, Sheet, Text, TextField, createStyles, useToast } from "@wise-biz/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView } from "react-native";

import { useController } from "../../../ui/context.tsx";
import { fromQty4, toQty4 } from "../../sell/model/qty.ts";
import { resolveScan } from "../../sell/model/scan.ts";
import { useWedgeScanner } from "../../sell/useWedge.ts";
import {
  ReceiveError,
  incomingTransfers,
  receiveTransfer,
  scanLine,
  undoLeak,
} from "../model/transfers.ts";

import type { IncomingTransfer, LineEdit, Received } from "../model/transfers.ts";

const useStyles = createStyles((t) => ({
  body: { padding: t.space[4], gap: t.space[3] },
}));

export interface ReceiveSheetProps {
  readonly visible: boolean;
  readonly operatorId: string;
  readonly onClose: () => void;
}

const statusOf = (t: IncomingTransfer): string => {
  const items = `${String(t.lines.length)} item${t.lines.length === 1 ? "" : "s"}`;
  switch (t.receipt?.state) {
    case undefined:
      return `${items}. Tap to receive.`;
    case "pending":
      return "Received here, waiting to send.";
    case "sent":
      return "Received.";
    case "refused":
      return `Refused${t.receipt.reason === undefined ? "" : `: ${t.receipt.reason}`}. Tap to fix and send again.`;
  }
};

/**
 * Receive stock transfers at this branch: pick a transfer on its way here, enter or scan what arrived per line, and
 * receive it in one go. The receipt is saved on the till and queued, so receiving works offline. No cost is shown.
 */
export function ReceiveSheet(p: ReceiveSheetProps) {
  const s = useStyles();
  const toast = useToast();
  const controller = useController();
  const deps = controller.sellDeps();
  const db = deps?.db;
  const [transfers, setTransfers] = useState<readonly IncomingTransfer[]>([]);
  const [transferId, setTransferId] = useState<string>();
  const [received, setReceived] = useState<Received>({});
  // The last quantity edit, so a wedge burst's first key that lands in a line field can be taken back.
  const lastEdit = useRef<LineEdit>({
    line: 0,
    prev: undefined,
    at: Number.NEGATIVE_INFINITY,
  });
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);

  const say = useCallback(
    (message: string, tone: "info" | "danger" | "success") => {
      toast.show({ message, tone });
    },
    [toast],
  );

  const load = useCallback(() => {
    if (db === undefined) return;
    incomingTransfers(db)
      .then((list) => {
        setTransfers(list);
        // A transfer can be received elsewhere while the sheet is away: drop the stale pick.
        setTransferId((cur) =>
          list.some((t) => t.transferId === cur && t.receipt?.state !== "pending")
            ? cur
            : undefined,
        );
      })
      .catch(() => {
        say("Transfers did not load. Try again.", "danger");
      });
  }, [db, say]);
  useEffect(() => {
    if (p.visible) load();
  }, [p.visible, load]);

  const current = transfers.find((t) => t.transferId === transferId);

  const pick = (t: IncomingTransfer) => {
    if (t.receipt?.state === "pending" || t.receipt?.state === "sent") return;
    setTransferId(t.transferId);
    setReceived({});
    setCode("");
  };

  const scan = useCallback(
    (raw: string, burstAt?: number) => {
      if (deps === undefined || current === undefined) return;
      const base = undoLeak(received, lastEdit.current, burstAt);
      const r = resolveScan(raw, { variantForBarcode: deps.indexes.variantForBarcode });
      const line = r.type === "variant" ? scanLine(current.lines, base, r.variantId) : undefined;
      if (line === undefined || r.type !== "variant") {
        setReceived(base);
        say(`Barcode ${raw.trim()} is not on this transfer.`, "danger");
        return;
      }
      // A weight or count label adds what it carries; any other scan is one item.
      const next = fromQty4((toQty4(base[line] ?? "0") ?? 0) + (toQty4(r.qty) ?? 10_000));
      setReceived({ ...base, [line]: next });
      setCode("");
      say(`Line ${String(line)}: ${next}.`, "success");
    },
    [deps, current, received, say],
  );

  useWedgeScanner(
    (c, at) => {
      scan(c, at);
    },
    p.visible && current !== undefined,
  );

  const submit = () => {
    if (deps === undefined || current === undefined) return;
    setBusy(true);
    receiveTransfer(
      { transaction: deps.transaction, now: Date.now, operatorId: p.operatorId },
      { transferId: current.transferId, received },
    )
      .then(() => {
        say(`Transfer ${String(current.transferNo)} received.`, "success");
        setTransferId(undefined);
        load();
      })
      .catch((e: unknown) => {
        say(
          e instanceof ReceiveError ? e.message : "The receipt was not saved. Try again.",
          "danger",
        );
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const differences =
    current?.lines.filter((l) => toQty4(received[l.line] ?? "") !== toQty4(l.dispatchedQty))
      .length ?? 0;
  const complete = current?.lines.every((l) => toQty4(received[l.line] ?? "") !== undefined);

  return (
    <Sheet visible={p.visible} title="Receive transfer" onClose={p.onClose} testID="receive-sheet">
      <ScrollView contentContainerStyle={s.body}>
        {current === undefined ? (
          transfers.length === 0 ? (
            <Text tone="muted" testID="receive-none">
              No transfer is on its way to this branch.
            </Text>
          ) : (
            transfers.map((t) => (
              <ListRow
                key={t.transferId}
                title={`Transfer ${String(t.transferNo)}`}
                subtitle={statusOf(t)}
                onPress={() => {
                  pick(t);
                }}
                divider
                testID={`transfer-${t.transferId}`}
              />
            ))
          )
        ) : (
          <>
            <Text variant="caption" tone="muted">
              {`Transfer ${String(current.transferNo)}. Enter what arrived, or scan each item.`}
            </Text>
            <Button
              label="Back to transfers"
              variant="ghost"
              onPress={() => {
                setTransferId(undefined);
              }}
              testID="receive-back"
            />
            <TextField
              label="Barcode"
              helper="Scan, or type it and press Add 1."
              value={code}
              onChangeText={setCode}
              autoCapitalize="none"
              testID="receive-code"
            />
            <Button
              label="Add 1"
              variant="secondary"
              disabled={code.trim() === ""}
              onPress={() => {
                scan(code);
              }}
              testID="receive-add"
            />
            {current.lines.map((l) => (
              <TextField
                key={l.line}
                label={`${l.name}, sent ${l.dispatchedQty}`}
                value={received[l.line] ?? ""}
                placeholder="0"
                onChangeText={(v) => {
                  lastEdit.current = {
                    line: l.line,
                    prev: received[l.line],
                    at: performance.now(),
                  };
                  setReceived({ ...received, [l.line]: v });
                }}
                {...((received[l.line] ?? "") !== "" && toQty4(received[l.line] ?? "") === undefined
                  ? { error: "Enter a quantity, up to 4 decimal places." }
                  : {})}
                keyboardType="decimal-pad"
                testID={`receive-line-${String(l.line)}`}
              />
            ))}
            <Button
              label="Fill as sent"
              variant="ghost"
              onPress={() => {
                setReceived(
                  Object.fromEntries(current.lines.map((l) => [l.line, l.dispatchedQty])),
                );
              }}
              testID="receive-fill"
            />
            <Button
              label={
                differences === 0
                  ? "Receive"
                  : `Receive with ${String(differences)} difference${differences === 1 ? "" : "s"}`
              }
              variant="primary"
              fullWidth
              disabled={complete !== true || busy}
              onPress={submit}
              testID="receive-submit"
            />
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}
