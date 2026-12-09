"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Alert, Button, Card, Row, SelectField, Stack, TextField } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import {
  buildProfilePatch,
  customerKeys,
  profileForm,
  type CustomerGroup,
  type CustomerProfile,
  type ProfileForm as Form,
} from "@/lib/customers.ts";
import { useTenant } from "@/lib/tenant.tsx";

/** Edit name, group, contact details and note. Sends only what changed; the server stamps each field. */
export function ProfileForm({
  customer,
  groups,
}: {
  readonly customer: CustomerProfile;
  readonly groups: readonly CustomerGroup[];
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  // `saved` is what the user last loaded or saved: edits are diffed against it, so a refetch never resets the form.
  const [saved, setSaved] = useState<Form>(() => profileForm(customer));
  const [form, setForm] = useState<Form>(saved);
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());

  const save = useCommand<null>(async (_, key) => {
    const built = buildProfilePatch(saved, form);
    if (!built.ok) {
      setErrors(built.errors);
      throw new Error("Check the highlighted fields.");
    }
    setErrors(new Map());
    if (Object.keys(built.body).length === 0) throw new Error("No changes to save.");
    await api("PATCH", `/v1/customers/${encodeURIComponent(customer.id)}`, {
      body: built.body,
      idempotencyKey: key,
    });
    setSaved(form);
    await qc.invalidateQueries({ queryKey: customerKeys.all(t) });
  });

  // An archived group stays visible on the customer, but is not offered for new picks.
  const groupOptions = [
    { value: "", label: "No group" },
    ...groups
      .filter((g) => g.archivedAt === null || g.id === customer.groupId)
      .map((g) => ({
        value: g.id,
        label: g.archivedAt === null ? g.name : `${g.name} (archived)`,
      })),
  ];
  const set = (k: keyof Form) => (e: { target: { value: string } }) => {
    setForm((f) => ({ ...f, [k]: e.target.value }));
  };

  return (
    <Card>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save.submit(null);
        }}
      >
        <Stack>
          <h2>Profile</h2>
          {save.error === null ? null : <Alert tone="danger">{save.error}</Alert>}
          <TextField
            label="Name"
            required
            value={form.displayName}
            error={errors.get("displayName")}
            onChange={set("displayName")}
          />
          <SelectField
            label="Group"
            value={form.groupId}
            options={groupOptions}
            onChange={set("groupId")}
          />
          <TextField
            label="Phone"
            type="tel"
            autoComplete="off"
            value={form.phone}
            error={errors.get("phone")}
            help="Leave empty to clear."
            onChange={set("phone")}
          />
          <TextField
            label="Email"
            inputMode="email"
            autoComplete="off"
            value={form.email}
            error={errors.get("email")}
            help="Leave empty to clear."
            onChange={set("email")}
          />
          <TextField
            label="Note"
            value={form.note}
            error={errors.get("note")}
            onChange={set("note")}
          />
          <Row spread>
            <span />
            <Button type="submit" busy={save.busy}>
              Save profile
            </Button>
          </Row>
        </Stack>
      </form>
    </Card>
  );
}
