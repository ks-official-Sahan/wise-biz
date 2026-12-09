import { Button, Text, TextField, createStyles } from "@wise-biz/ui";
import { useState } from "react";
import { View } from "react-native";

import { formatMinor } from "../../sell/model/view.ts";
import { planRedemption } from "../model/loyalty.ts";

import type { TenderEntry } from "../../tender/model/tender.ts";
import type { LoyaltyView, RedemptionPlan } from "../model/loyalty.ts";

const useStyles = createStyles((t) => ({
  panel: { gap: t.space[3] },
  row: { flexDirection: "row", flexWrap: "wrap", gap: t.space[2] },
}));

type Refusal = Extract<RedemptionPlan, { ok: false }>["reason"];

const MESSAGE: Record<Refusal, string> = {
  no_customer: "Attach a customer to use points.",
  disabled: "Points are not on for this store.",
  currency: "Points cannot pay in this currency.",
  nothing: "No points can be used for this amount. Check the points typed and the amount owed.",
  over_cap: "That is more points than can be used offline right now.",
};

export interface PointsPanelProps {
  readonly view: LoyaltyView;
  readonly customerId: string;
  readonly currency: string;
  readonly remainingMinor: number;
  /** Loyalty tenders already on this sale: their points count against the cap. */
  readonly tenders: readonly TenderEntry[];
  readonly locale: string;
  readonly onRedeem: (amountMinor: number) => void;
}

/** Redeem points as a tender. The cap, currency and owed amount are checked by planRedemption, never here. */
export function PointsPanel(p: PointsPanelProps) {
  const s = useStyles();
  const [entry, setEntry] = useState("");
  const [error, setError] = useState<string>();
  const { view } = p;

  const tendered = p.tenders.reduce(
    (n, t) => (t.kind === "loyalty" ? n + Math.ceil(t.amountMinor / view.pointValueMinor) : n),
    0,
  );
  const available = Math.max(0, view.capPoints - tendered);
  // What can be used now: within the cap and never more points than the amount owed is worth.
  const usable = Math.min(available, Math.floor(p.remainingMinor / view.pointValueMinor));
  const worth = (points: number) =>
    formatMinor(points * view.pointValueMinor, p.currency, p.locale);
  const typed = /^\d+$/.test(entry) ? Number(entry) : 0;

  const use = (requestedPoints: number) => {
    const plan = planRedemption(
      { ...view, capPoints: available },
      {
        customerId: p.customerId,
        currency: p.currency,
        remainingMinor: p.remainingMinor,
        requestedPoints,
      },
    );
    if (!plan.ok) {
      setError(MESSAGE[plan.reason]);
      return;
    }
    setError(undefined);
    setEntry("");
    p.onRedeem(plan.amountMinor);
  };

  return (
    <View style={s.panel} testID="points-panel">
      <Text tone="muted">{`Balance ${String(view.balance)} points`}</Text>
      <Text testID="points-usable">{`Can use now: ${String(usable)} points (${worth(usable)})`}</Text>
      <TextField
        label="Points to use"
        value={entry}
        onChangeText={(t) => {
          setEntry(t.replace(/\D/g, ""));
        }}
        keyboardType="number-pad"
        testID="points-entry"
      />
      <View style={s.row}>
        <Button
          label="Use max"
          variant="secondary"
          onPress={() => {
            use(usable);
          }}
          disabled={usable === 0}
          testID="points-max"
        />
        <Button
          label="Use these points"
          onPress={() => {
            if (typed > usable) setError(`Only ${String(usable)} points can be used now.`);
            else use(typed);
          }}
          disabled={typed === 0}
          testID="points-use"
        />
      </View>
      {error === undefined ? null : (
        <View role="alert">
          <Text tone="danger" testID="points-error">
            {error}
          </Text>
        </View>
      )}
    </View>
  );
}
