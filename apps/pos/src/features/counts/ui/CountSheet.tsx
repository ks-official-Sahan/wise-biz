import { uuidv7 } from "@wise-biz/ids";
import { Button, ListRow, Sheet, Text, TextField, createStyles, useToast } from "@wise-biz/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";

import { useController } from "../../../ui/context.tsx";
import { resolveScan } from "../../sell/model/scan.ts";
import { useWedgeScanner } from "../../sell/useWedge.ts";
import { CountError, countTally, openCounts, qtyForScan, recordScan } from "../model/counts.ts";

import type { OpenCount, QtyEdit, TallyLine } from "../model/counts.ts";

const useStyles = createStyles((t) => ({
  body: { padding: t.space[4], gap: t.space[3] },
}));

const TALLY_REFRESH_MS = 5_000;

export interface CountSheetProps {
  readonly visible: boolean;
  readonly operatorId: string;
  readonly onClose: () => void;
}

const kindLabel = (c: OpenCount) =>
  `${c.kind === "full" ? "Full count" : `Cycle count, ${String(c.variantIds?.length ?? 0)} items`}${c.blind ? " (blind)" : ""}`;

/**
 * Count stock at this branch: pick an open count, then scan or type each item with the quantity on the shelf. Every
 * scan is saved on the till and queued, so counting keeps working offline. Expected quantities are never shown.
 */
export function CountSheet(p: CountSheetProps) {
  const s = useStyles();
  const toast = useToast();
  const controller = useController();
  const deps = controller.sellDeps();
  const db = deps?.db;
  const [counts, setCounts] = useState<readonly OpenCount[]>([]);
  const [countId, setCountId] = useState<string>();
  const [qty, setQty] = useState("1");
  const qtyEdit = useRef<QtyEdit>({ prev: "1", at: Number.NEGATIVE_INFINITY });
  const [code, setCode] = useState("");
  // Tagged with its count so a switch never shows the last count's lines.
  const [tally, setTally] = useState<{ countId: string; lines: readonly TallyLine[] }>();

  const say = useCallback(
    (message: string, tone: "info" | "danger" | "success") => {
      toast.show({ message, tone });
    },
    [toast],
  );

  useEffect(() => {
    if (!p.visible || db === undefined) return;
    openCounts(db)
      .then((list) => {
        setCounts(list);
        // An open count can close while the sheet is away: drop the stale pick; one open count is picked for you.
        setCountId((cur) =>
          list.some((c) => c.countId === cur)
            ? cur
            : list.length === 1
              ? list[0]?.countId
              : undefined,
        );
      })
      .catch(() => {
        say("Open counts did not load. Try again.", "danger");
      });
  }, [p.visible, db, say]);

  const refresh = useCallback(() => {
    if (db === undefined || countId === undefined) return;
    countTally(db, countId)
      .then((lines) => {
        setTally({ countId, lines });
      })
      .catch(() => undefined);
  }, [db, countId]);
  useEffect(() => {
    if (!p.visible || countId === undefined) return;
    refresh();
    // Acks arrive in the background; re-read so sent and refused scans show without a tap.
    const id = setInterval(refresh, TALLY_REFRESH_MS);
    return () => {
      clearInterval(id);
    };
  }, [p.visible, countId, refresh]);

  const count = useCallback(
    (raw: string, burstAt?: number): Promise<void> => {
      if (deps === undefined || countId === undefined) return Promise.resolve();
      const typed = qtyForScan(qty, qtyEdit.current, burstAt);
      if (typed !== qty) setQty(typed);
      const r = resolveScan(raw, { variantForBarcode: deps.indexes.variantForBarcode });
      if (r.type !== "variant") {
        say(`Barcode ${raw.trim()} is not on this till.`, "danger");
        return Promise.resolve();
      }
      const n = r.measured ? r.qty : typed;
      return recordScan(
        {
          transaction: deps.transaction,
          now: Date.now,
          newId: uuidv7,
          operatorId: p.operatorId,
        },
        { countId, variantId: r.variantId, qty: n },
      )
        .then(() => {
          say(`Counted ${n}.`, "success");
          setQty("1");
          setCode("");
          refresh();
        })
        .catch((e: unknown) => {
          say(
            e instanceof CountError ? e.message : "The scan was not saved. Scan again.",
            "danger",
          );
        });
    },
    [deps, countId, qty, p.operatorId, refresh, say],
  );

  useWedgeScanner((c, at) => void count(c, at), p.visible && countId !== undefined);

  const current = counts.find((c) => c.countId === countId);
  return (
    <Sheet visible={p.visible} title="Stock count" onClose={p.onClose} testID="count-sheet">
      <ScrollView contentContainerStyle={s.body}>
        {current === undefined ? (
          counts.length === 0 ? (
            <Text tone="muted" testID="count-none">
              No count is open at this branch. Start one in the console.
            </Text>
          ) : (
            counts.map((c) => (
              <ListRow
                key={c.countId}
                title={kindLabel(c)}
                subtitle="Tap to count"
                onPress={() => {
                  setCountId(c.countId);
                }}
                divider
                testID={`count-${c.countId}`}
              />
            ))
          )
        ) : (
          <>
            <Text variant="caption" tone="muted">
              {kindLabel(current)}
            </Text>
            {counts.length > 1 ? (
              <Button
                label="Pick another count"
                variant="ghost"
                onPress={() => {
                  setCountId(undefined);
                }}
                testID="count-switch"
              />
            ) : null}
            <TextField
              label="Quantity on the shelf"
              helper="Set before you scan. Goes back to 1 after each scan."
              value={qty}
              onChangeText={(v) => {
                qtyEdit.current = { prev: qty, at: performance.now() };
                setQty(v);
              }}
              keyboardType="decimal-pad"
              testID="count-qty"
            />
            <TextField
              label="Barcode"
              helper="Scan, or type it and press Count."
              value={code}
              onChangeText={setCode}
              autoCapitalize="none"
              testID="count-code"
            />
            <Button
              label="Count"
              variant="primary"
              fullWidth
              disabled={code.trim() === ""}
              onPress={() => count(code)}
              testID="count-add"
            />
            <View testID="count-tally">
              {(tally !== undefined && tally.countId === countId ? tally.lines : []).map((l) => (
                <ListRow
                  key={l.variantId}
                  title={l.name}
                  subtitle={
                    l.refused > 0
                      ? `${String(l.refused)} scan${l.refused === 1 ? "" : "s"} refused${l.reason === undefined ? "" : `: ${l.reason}`}`
                      : l.pending > 0
                        ? `${String(l.pending)} waiting to send`
                        : "Sent"
                  }
                  trailing={<Text variant="body">{l.qty}</Text>}
                  divider
                />
              ))}
            </View>
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}
