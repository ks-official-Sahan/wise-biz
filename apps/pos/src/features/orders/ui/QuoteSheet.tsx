import { Button, Sheet, Text, TextField, createStyles } from "@wise-biz/ui";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import type { QuoteLoad, QuoteForSale } from "../../sell/model/sell-model.ts";
import type { OrdersPort, QuoteReason } from "../model/orders.ts";

const useStyles = createStyles((t) => ({
  body: { padding: t.space[4], gap: t.space[3] },
}));

const QUOTE_MESSAGE: Record<QuoteReason, string> = {
  not_found: "No quote has that number.",
  offline: "You are offline, so quotes cannot be looked up. Sales keep working.",
  forbidden: "This operator cannot load quotes.",
  limited: "Too many lookups from this terminal. Wait a minute and try again.",
  error: "The quote did not load. Try again.",
};

const LOAD_MESSAGE: Record<Exclude<QuoteLoad["type"], "loaded">, string> = {
  not_ready: "Prices are still downloading. Try again in a moment.",
  already_loaded: "This sale already has a quote. Finish or park it first.",
  currency: "This quote is in another currency and cannot go on this sale.",
  empty: "This quote has no lines.",
  unknown_variant: "A product on this quote is not on this terminal yet. Sync, then try again.",
  bad_qty: "A quantity on this quote cannot be sold on this till.",
};

export interface QuoteSheetProps {
  readonly visible: boolean;
  readonly orders: Pick<OrdersPort, "quote">;
  /** Puts the quote on the sale. Resolves with what happened; the sheet closes when it loaded. */
  readonly onLoad: (q: QuoteForSale) => Promise<QuoteLoad>;
  readonly onClose: () => void;
}

/** Load a quote onto the sale by its number, at the quoted prices. Online lookup; the lines then sell offline. */
export function QuoteSheet(p: QuoteSheetProps) {
  const s = useStyles();
  const [no, setNo] = useState("");
  const [error, setError] = useState<string>();

  const find = (): Promise<void> => {
    setError(undefined);
    return p.orders
      .quote(no)
      .then(async (r) => {
        if (!r.ok) {
          setError(QUOTE_MESSAGE[r.reason]);
          return;
        }
        const loaded = await p.onLoad(r.quote);
        if (loaded.type === "loaded") {
          setNo("");
          p.onClose();
        } else setError(LOAD_MESSAGE[loaded.type]);
      })
      .catch(() => {
        setError(QUOTE_MESSAGE.error);
      });
  };

  return (
    <Sheet visible={p.visible} title="Quote" onClose={p.onClose} testID="quote-sheet">
      <ScrollView contentContainerStyle={s.body}>
        <TextField
          label="Quote number"
          value={no}
          onChangeText={setNo}
          autoCapitalize="characters"
          testID="quote-no"
        />
        {error === undefined ? null : (
          <View role="alert">
            <Text tone="danger">{error}</Text>
          </View>
        )}
        <Button
          label="Load quote"
          variant="primary"
          fullWidth
          disabled={no.trim() === ""}
          onPress={find}
          testID="quote-load"
        />
      </ScrollView>
    </Sheet>
  );
}
