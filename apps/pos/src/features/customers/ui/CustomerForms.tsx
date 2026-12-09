import { Button, TextField, Text, createStyles } from "@wise-biz/ui";
import { useState } from "react";
import { View } from "react-native";

import type { CustomerPort } from "./CustomerSheet.tsx";
import type { LookupResult, RecentCustomer } from "../model/attach.ts";

const useStyles = createStyles((t) => ({
  panel: { gap: t.space[3] },
}));

const LOOKUP_MESSAGE: Record<Extract<LookupResult, { ok: false }>["reason"], string> = {
  offline:
    "You are offline, so phone and email lookup is off. Scan the loyalty card or create the customer.",
  not_found: "No customer matches that phone or email. Create one instead.",
  limited: "Too many lookups from this terminal. Wait a minute and try again.",
  error: "The lookup failed. Try again, or create the customer.",
};

/** Online find by phone or email. Shows only the customer's name; the typed value never leaves this component. */
export function FindPanel({
  customers,
  onAttach,
}: {
  readonly customers: CustomerPort;
  readonly onAttach: (c: RecentCustomer) => void;
}) {
  const s = useStyles();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<RecentCustomer>();
  const [error, setError] = useState<string>();
  const q = query.trim();

  const find = () => {
    if (q === "" || busy) return;
    setBusy(true);
    setError(undefined);
    setFound(undefined);
    customers
      .lookup(q.includes("@") ? { email: q } : { phone: q })
      .then((r) => {
        if (r.ok) setFound(r.customer);
        else setError(LOOKUP_MESSAGE[r.reason]);
      })
      .catch(() => {
        setError(LOOKUP_MESSAGE.error);
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <View style={s.panel}>
      <TextField
        label="Phone or email"
        value={query}
        onChangeText={setQuery}
        autoCapitalize="none"
        testID="customer-find-query"
      />
      <Button
        label="Find customer"
        onPress={find}
        loading={busy}
        disabled={q === ""}
        fullWidth
        testID="customer-find"
      />
      {error === undefined ? null : (
        <View role="alert">
          <Text tone="danger" testID="customer-find-error">
            {error}
          </Text>
        </View>
      )}
      {found === undefined ? null : (
        <Button
          label={`Attach ${found.displayName}`}
          onPress={() => {
            onAttach(found);
          }}
          fullWidth
          testID="customer-find-attach"
        />
      )}
    </View>
  );
}

/** Quick create: name required, phone and email optional. Queued offline as a sync command. */
export function CreatePanel({
  customers,
  onCreated,
}: {
  readonly customers: CustomerPort;
  readonly onCreated: (c: RecentCustomer) => void;
}) {
  const s = useStyles();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const create = () => {
    if (name.trim() === "" || busy) return;
    setBusy(true);
    setError(undefined);
    customers
      .quickCreate({
        displayName: name.trim(),
        ...(phone.trim() === "" ? {} : { phone: phone.trim() }),
        ...(email.trim() === "" ? {} : { email: email.trim() }),
      })
      .then(onCreated)
      .catch(() => {
        setError("Could not create the customer. Check the name, phone and email.");
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <View style={s.panel}>
      <TextField label="Name" value={name} onChangeText={setName} testID="customer-create-name" />
      <TextField
        label="Phone (optional)"
        value={phone}
        onChangeText={setPhone}
        keyboardType="phone-pad"
        testID="customer-create-phone"
      />
      <TextField
        label="Email (optional)"
        value={email}
        onChangeText={setEmail}
        keyboardType="email-address"
        autoCapitalize="none"
        testID="customer-create-email"
      />
      {error === undefined ? null : (
        <View role="alert">
          <Text tone="danger" testID="customer-create-error">
            {error}
          </Text>
        </View>
      )}
      <Button
        label="Create and attach"
        onPress={create}
        loading={busy}
        disabled={name.trim() === ""}
        fullWidth
        testID="customer-create"
      />
    </View>
  );
}
