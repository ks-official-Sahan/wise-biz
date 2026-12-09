"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Alert, Button, Dialog, Row, Stack, TextField } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import { customerKeys } from "@/lib/customers.ts";
import { useAttemptKey } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./customers.module.css";

import type { CustomerSummary } from "@/lib/customers.ts";

/** Adds a customer with a name and optional contact details. Opens the new record when the API accepts it. */
export function CustomerCreateDialog({
  onClose,
  onCreated,
}: {
  readonly onClose: () => void;
  readonly onCreated: (id: string) => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const keyFor = useAttemptKey();

  const create = useCommand<Record<string, string>>(
    async (body, key) => {
      const created = await api<CustomerSummary>("POST", "/v1/customers", {
        body,
        idempotencyKey: key,
      });
      await qc.invalidateQueries({ queryKey: customerKeys.all(t) });
      onCreated(created.id);
    },
    undefined,
    { keyed: true },
  );

  return (
    <Dialog open title="Add customer" onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault();
          const displayName = name.trim();
          if (displayName === "") {
            setNameError("Enter a name.");
            return;
          }
          setNameError(undefined);
          const body: Record<string, string> = {
            // The id is the customer's identity on the server: stable for this form content, so a retry replays.
            id: keyFor(JSON.stringify([name, phone, email])),
            displayName,
          };
          if (phone.trim() !== "") body.phone = phone.trim();
          if (email.trim() !== "") body.email = email.trim();
          void create.submit(body);
        }}
      >
        <Stack>
          {create.error === null ? null : <Alert tone="danger">{create.error}</Alert>}
          <TextField
            label="Name"
            required
            autoComplete="off"
            value={name}
            error={nameError}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
          <TextField
            label="Phone (optional)"
            type="tel"
            autoComplete="off"
            value={phone}
            onChange={(e) => {
              setPhone(e.target.value);
            }}
          />
          <TextField
            label="Email (optional)"
            type="text"
            inputMode="email"
            autoComplete="off"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
          />
          <Row spread>
            <Button variant="ghost" disabled={create.busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" busy={create.busy}>
              Add customer
            </Button>
          </Row>
        </Stack>
      </form>
    </Dialog>
  );
}
