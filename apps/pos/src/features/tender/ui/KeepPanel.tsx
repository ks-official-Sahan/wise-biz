import { Button, Chip, Text, TextField, createStyles } from "@wise-biz/ui";
import { useRef, useState } from "react";
import { View } from "react-native";

import { formatMinor } from "../../sell/model/view.ts";
import { keepPicks, parseMajor } from "../model/tender.ts";

const useStyles = createStyles((t) => ({
  panel: { gap: t.space[3] },
  row: { flexDirection: "row", flexWrap: "wrap", gap: t.space[2] },
}));

export interface KeepPanelProps {
  /** The cash change the customer can keep as points. */
  readonly keepableMinor: number;
  readonly currency: string;
  readonly locale: string;
  /** False asks for the customer's mobile number: they are found or joined before the sale is saved. */
  readonly customerAttached: boolean;
  /** Rejects when the customer could not be found or joined; the panel stays open. */
  readonly onKeep: (minor: number, phone: string | undefined) => Promise<void>;
  readonly onSkip: () => void;
}

/**
 * Change to points (ADR 0037): after cash with change, the customer may keep some or all of it as loyalty points. The
 * mobile number is typed here only, and goes only to the customer lookup.
 */
export function KeepPanel(p: KeepPanelProps) {
  const s = useStyles();
  const [picked, setPicked] = useState<number>();
  const [other, setOther] = useState("");
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // A second tap before the re-render must not look the customer up (or join them) twice.
  const inFlight = useRef(false);
  const fmt = (m: number) => formatMinor(m, p.currency, p.locale);

  const typed = other.trim() === "" ? undefined : parseMajor(other, p.currency);
  const amount = other.trim() === "" ? picked : typed;
  const amountOk = amount !== undefined && amount > 0 && amount <= p.keepableMinor;
  const ready = amountOk && (p.customerAttached || phone.trim() !== "") && !busy;

  const keep = () => {
    if (!ready || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    p.onKeep(amount, p.customerAttached ? undefined : phone.trim())
      .catch(() => {
        setError("Could not find or add the customer. Try again, or give all the change.");
      })
      .finally(() => {
        inFlight.current = false;
        setBusy(false);
      });
  };

  return (
    <View style={s.panel} testID="tender-keep">
      <Text variant="title" numeric testID="tender-keep-change">
        {`Change ${fmt(p.keepableMinor)}`}
      </Text>
      <Text tone="muted">Keep some of the change as points?</Text>
      <View style={s.row} accessibilityRole="radiogroup" accessibilityLabel="Change to keep">
        {keepPicks(p.keepableMinor, p.currency).map((m, i) => (
          <Chip
            key={m}
            label={m === p.keepableMinor ? `All ${fmt(m)}` : fmt(m)}
            selected={other.trim() === "" && picked === m}
            kind="radio"
            onPress={() => {
              setOther("");
              setPicked(m);
            }}
            testID={`tender-keep-pick-${String(i)}`}
          />
        ))}
      </View>
      <TextField
        label="Other amount"
        value={other}
        onChangeText={setOther}
        keyboardType="decimal-pad"
        {...(typed !== undefined && !amountOk
          ? { error: `Up to ${fmt(p.keepableMinor)}` }
          : other.trim() !== "" && typed === undefined
            ? { error: "Enter an amount" }
            : {})}
        testID="tender-keep-other"
      />
      {p.customerAttached ? null : (
        <TextField
          label="Customer mobile"
          value={phone}
          onChangeText={setPhone}
          keyboardType="phone-pad"
          helper="Finds the customer, or joins them to loyalty."
          testID="tender-keep-phone"
        />
      )}
      {error === undefined ? null : (
        <View role="alert">
          <Text tone="danger" testID="tender-keep-error">
            {error}
          </Text>
        </View>
      )}
      <Button
        label={amountOk ? `Keep ${fmt(amount)} as points` : "Keep as points"}
        onPress={keep}
        disabled={!ready}
        fullWidth
        size="lg"
        testID="tender-keep-confirm"
      />
      <Button
        label="No thanks, give all change"
        variant="secondary"
        onPress={p.onSkip}
        fullWidth
        testID="tender-keep-skip"
      />
    </View>
  );
}
