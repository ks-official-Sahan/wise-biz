import { Button, ListRow, Sheet, Tabs, Text, createStyles } from "@wise-biz/ui";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";

import { CreatePanel, FindPanel } from "./CustomerForms.tsx";

import type { LookupResult, RecentCustomer } from "../model/attach.ts";

const useStyles = createStyles((t) => ({
  body: { padding: t.space[4], gap: t.space[3] },
  attached: { gap: t.space[2] },
}));

/** The controller's customer methods, as the sheet uses them. */
export interface CustomerPort {
  readonly recent: () => Promise<RecentCustomer[]>;
  readonly lookup: (q: { phone?: string; email?: string }) => Promise<LookupResult>;
  readonly quickCreate: (input: {
    displayName: string;
    phone?: string;
    email?: string;
  }) => Promise<RecentCustomer>;
}

export interface CustomerSheetProps {
  readonly visible: boolean;
  readonly customers: CustomerPort;
  /** The name of the customer on this sale, or undefined for none. */
  readonly attachedLabel: string | undefined;
  readonly onAttach: (c: RecentCustomer) => void;
  readonly onDetach: () => void;
  readonly onClose: () => void;
}

const TABS = [
  { key: "recent", label: "Recent" },
  { key: "find", label: "Find" },
  { key: "create", label: "New" },
];

/** Attach a customer to the sale: recent ones, online find by phone or email, or a quick create. */
export function CustomerSheet(p: CustomerSheetProps) {
  const s = useStyles();
  const [tab, setTab] = useState("recent");
  const [recents, setRecents] = useState<readonly RecentCustomer[]>([]);

  useEffect(() => {
    if (!p.visible) return;
    p.customers
      .recent()
      .then(setRecents)
      .catch(() => {
        setRecents([]);
      });
  }, [p.visible, p.customers]);

  return (
    <Sheet visible={p.visible} title="Customer" onClose={p.onClose} testID="customer-sheet">
      <ScrollView contentContainerStyle={s.body}>
        {p.attachedLabel === undefined ? (
          <Text tone="muted">No customer on this sale.</Text>
        ) : (
          <View style={s.attached}>
            <Text testID="customer-attached">{`On this sale: ${p.attachedLabel}`}</Text>
            <Button
              label="Detach customer"
              variant="secondary"
              onPress={p.onDetach}
              fullWidth
              testID="customer-detach"
            />
          </View>
        )}
        <Tabs
          items={TABS}
          value={tab}
          onChange={setTab}
          accessibilityLabel="Customer lookup"
          testID="customer-tabs"
        />
        {tab === "recent" ? (
          recents.length === 0 ? (
            <Text tone="muted">No recent customers on this terminal yet.</Text>
          ) : (
            recents.map((c) => (
              <ListRow
                key={c.id}
                title={c.displayName}
                subtitle="Tap to attach"
                onPress={() => {
                  p.onAttach(c);
                }}
                testID={`customer-recent-${c.id}`}
              />
            ))
          )
        ) : tab === "find" ? (
          <FindPanel customers={p.customers} onAttach={p.onAttach} />
        ) : (
          <CreatePanel customers={p.customers} onCreated={p.onAttach} />
        )}
      </ScrollView>
    </Sheet>
  );
}
