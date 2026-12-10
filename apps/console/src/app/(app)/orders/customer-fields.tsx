"use client";

import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { Alert, Button, SelectField, TextField, styles } from "@/components/ui.tsx";
import { useDebounced } from "@/components/variant-picker.tsx";
import { api } from "@/lib/api.ts";
import {
  addressText,
  customerKeys,
  customerListQuery,
  useCustomer,
  type CustomerPage,
} from "@/lib/customers.ts";
import { mayShow, useHeldPermissions } from "@/lib/permissions.ts";

/** The customer an order or quote is for: a name search, or blank for a walk-in. */
export interface PickedCustomer {
  readonly id: string;
  readonly name: string;
}

/**
 * Name search over GET /v1/customers. Phone and email are not searchable here on purpose: they go through POST /lookup
 * so they never reach a URL.
 */
export function CustomerPicker({
  t,
  value,
  error,
  help,
  onChange,
}: {
  readonly t: string;
  readonly value: PickedCustomer | null;
  readonly error?: string | undefined;
  readonly help: string;
  readonly onChange: (c: PickedCustomer | null) => void;
}) {
  const [query, setQuery] = useState("");
  const q = useDebounced(query.trim(), 250);
  const inputRef = useRef<HTMLInputElement>(null);
  // Without customers:read the search answers 404; say so instead of showing a failure.
  const canSearch = mayShow(useHeldPermissions(t).data, "customers:read");
  const filters = { q, groupId: "", duplicates: false };
  const search = useQuery({
    queryKey: [...customerKeys.list(t, filters), "pick"],
    queryFn: ({ signal }) =>
      api<CustomerPage>("GET", `/v1/customers?${customerListQuery(filters, null)}`, { signal }),
    enabled: canSearch && q !== "" && value === null,
    staleTime: 15_000,
    select: (d) => d.items.filter((c) => c.mergedInto === null).slice(0, 8),
  });

  if (value !== null) {
    return (
      <div>
        <p>
          Customer: <strong>{value.name}</strong>{" "}
          <Button
            variant="ghost"
            aria-label={`Change customer ${value.name}`}
            onClick={() => {
              onChange(null);
              setQuery("");
            }}
          >
            Change
          </Button>
        </p>
        {error === undefined ? null : <Alert tone="danger">{error}</Alert>}
      </div>
    );
  }
  if (!canSearch) {
    return (
      <p className={styles.muted}>Customer: none. Attaching a customer needs customer access.</p>
    );
  }
  return (
    <div>
      <TextField
        ref={inputRef}
        label="Customer (optional)"
        type="search"
        help={help}
        error={error}
        value={query}
        onKeyDown={(e) => {
          // Enter in the search box must not submit the form around it.
          if (e.key === "Enter") e.preventDefault();
        }}
        onChange={(e) => {
          setQuery(e.target.value);
        }}
      />
      <p className={styles.muted} aria-live="polite">
        {search.isSuccess && q !== "" ? `${String(search.data.length)} customer(s).` : ""}
      </p>
      {search.isError ? <Alert tone="danger">Customer search failed. Try again.</Alert> : null}
      {q === "" ? null : (
        <ul>
          {(search.data ?? []).map((c) => (
            <li key={c.id}>
              {c.displayName}{" "}
              <Button
                variant="ghost"
                aria-label={`Choose ${c.displayName}`}
                onClick={() => {
                  onChange({ id: c.id, name: c.displayName });
                }}
              >
                Choose
              </Button>
            </li>
          ))}
          {search.isSuccess && search.data.length === 0 ? <li>No customer found.</li> : null}
        </ul>
      )}
    </div>
  );
}

/** The chosen customer's saved addresses as a pick list. */
export function DeliveryAddressField({
  t,
  customerId,
  value,
  error,
  onChange,
}: {
  readonly t: string;
  readonly customerId: string;
  readonly value: string;
  readonly error?: string | undefined;
  readonly onChange: (addressId: string) => void;
}) {
  const profile = useCustomer(t, customerId);
  if (profile.isPending) return <p className={styles.muted}>Loading addresses…</p>;
  if (profile.isError) {
    return <Alert tone="danger">Could not load this customer&apos;s addresses.</Alert>;
  }
  const addresses = profile.data.addresses;
  if (addresses.length === 0) {
    return (
      <Alert tone="info">
        This customer has no saved address. Add one on their profile first.
        {error === undefined ? null : ` ${error}`}
      </Alert>
    );
  }
  return (
    <SelectField
      label="Delivery address"
      value={value}
      error={error}
      options={[
        { value: "", label: "Pick an address" },
        ...addresses.map((a) => ({ value: a.id, label: `${a.label} · ${addressText(a)}` })),
      ]}
      onChange={(e) => {
        onChange(e.target.value);
      }}
    />
  );
}
