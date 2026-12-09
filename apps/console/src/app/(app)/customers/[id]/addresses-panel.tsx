"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { ConfirmAction } from "@/components/confirm-action.tsx";
import {
  Alert,
  Badge,
  Button,
  Card,
  Empty,
  Row,
  Stack,
  TextField,
  styles,
} from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import {
  buildAddress,
  customerKeys,
  type AddressForm,
  type CustomerAddress,
} from "@/lib/customers.ts";
import { useReturnFocus } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../customers.module.css";

const EMPTY: AddressForm = {
  label: "",
  line1: "",
  line2: "",
  city: "",
  region: "",
  postalCode: "",
  country: "",
};

export function AddressesPanel({
  customerId,
  addresses,
}: {
  readonly customerId: string;
  readonly addresses: readonly CustomerAddress[];
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: customerKeys.all(t) });
  const base = `/v1/customers/${encodeURIComponent(customerId)}/addresses` as const;
  const [form, setForm] = useState<AddressForm>(EMPTY);
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [removing, setRemoving] = useState<CustomerAddress | null>(null);
  const focus = useReturnFocus();

  const add = useCommand<Record<string, string>>(
    async (body, key) => {
      await api("POST", base, { body, idempotencyKey: key });
      setForm(EMPTY);
      await refresh();
    },
    undefined,
    { keyed: true },
  );

  const remove = (address: CustomerAddress) => (key: string) =>
    api(
      "DELETE",
      `/v1/customers/${encodeURIComponent(customerId)}/addresses/${encodeURIComponent(address.id)}`,
      {
        body: {},
        idempotencyKey: key,
      },
    ).then(refresh);

  const set = (k: keyof AddressForm) => (e: { target: { value: string } }) => {
    setForm((f) => ({ ...f, [k]: e.target.value }));
  };

  return (
    <Card>
      <Stack>
        <h2>Addresses</h2>
        {addresses.length === 0 ? (
          <Empty title="No addresses">Add one below.</Empty>
        ) : (
          <ul className={s.list} aria-label="Addresses">
            {addresses.map((a) => (
              <li key={a.id} className={s.item}>
                <Row spread>
                  <span>
                    {a.label === "" ? "Address" : a.label}
                    {a.isDefault ? (
                      <>
                        {" "}
                        <Badge tone="accent">Default</Badge>
                      </>
                    ) : null}
                    <br />
                    <span className={styles.muted}>
                      {[a.line1, a.line2, a.city, a.region, a.postalCode, a.country]
                        .filter(Boolean)
                        .join(", ")}
                    </span>
                  </span>
                  <Button
                    variant="secondary"
                    onClick={(e) => {
                      focus.remember(e.currentTarget);
                      setRemoving(a);
                    }}
                  >
                    {`Remove ${a.label === "" ? "address" : a.label}`}
                  </Button>
                </Row>
              </li>
            ))}
          </ul>
        )}

        {add.error === null ? null : <Alert tone="danger">{add.error}</Alert>}
        <form
          className={s.form}
          onSubmit={(e) => {
            e.preventDefault();
            const built = buildAddress(form);
            if (!built.ok) {
              setErrors(built.errors);
              return;
            }
            setErrors(new Map());
            void add.submit(built.body);
          }}
        >
          <h3>Add an address</h3>
          <div className={s.grid}>
            <TextField
              label="Label"
              help="Home, work, or similar"
              value={form.label}
              onChange={set("label")}
            />
            <TextField
              label="Address line 1"
              required
              value={form.line1}
              error={errors.get("line1")}
              onChange={set("line1")}
            />
            <TextField label="Address line 2" value={form.line2} onChange={set("line2")} />
            <TextField
              label="City"
              required
              value={form.city}
              error={errors.get("city")}
              onChange={set("city")}
            />
            <TextField label="Region" value={form.region} onChange={set("region")} />
            <TextField label="Postal code" value={form.postalCode} onChange={set("postalCode")} />
            <TextField
              label="Country"
              required
              help="Two letters, such as LK"
              maxLength={2}
              autoComplete="country"
              value={form.country}
              error={errors.get("country")}
              onChange={set("country")}
            />
          </div>
          <Row spread>
            <span />
            <Button type="submit" busy={add.busy}>
              Add address
            </Button>
          </Row>
        </form>
      </Stack>

      {removing === null ? null : (
        <ConfirmAction
          title="Remove this address?"
          confirmLabel="Remove address"
          danger
          onClose={() => {
            setRemoving(null);
            focus.restore();
          }}
          run={remove(removing)}
        >
          <p>
            {removing.line1}, {removing.city}. It cannot be restored.
          </p>
        </ConfirmAction>
      )}
    </Card>
  );
}
