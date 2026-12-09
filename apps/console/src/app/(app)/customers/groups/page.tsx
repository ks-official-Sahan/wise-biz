"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import {
  Alert,
  Badge,
  Button,
  Empty,
  ErrorState,
  LinkButton,
  Row,
  SkeletonRows,
  Stack,
  TextField,
  styles,
} from "@/components/ui.tsx";
import { api, isNotFound } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import { buildGroupName, customerKeys, useGroups, type CustomerGroup } from "@/lib/customers.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../customers.module.css";

export default function CustomerGroupsPage() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const groups = useGroups(t);
  const [newName, setNewName] = useState("");
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const refresh = () => qc.invalidateQueries({ queryKey: customerKeys.all(t) });

  const create = useCommand<{ readonly name: string }>(
    async (body, key) => {
      await api<CustomerGroup>("POST", "/v1/customers/groups", { body, idempotencyKey: key });
      setNewName("");
      await refresh();
    },
    undefined,
    { keyed: true },
  );

  return (
    <Stack>
      <Row spread>
        <h1>Customer groups</h1>
        <div className={s.actions}>
          <LinkButton variant="secondary" href="/customers/campaigns">
            Campaigns
          </LinkButton>
          <LinkButton variant="secondary" href="/customers">
            All customers
          </LinkButton>
        </div>
      </Row>
      <p className={styles.muted}>
        Groups sort customers, such as staff or wholesale. Archived groups stay on their customers
        but cannot be picked for new ones.
      </p>

      <form
        className={s.search}
        onSubmit={(e) => {
          e.preventDefault();
          const built = buildGroupName(newName);
          if (!built.ok) {
            setNameError(built.errors.get("name"));
            return;
          }
          setNameError(undefined);
          void create.submit(built.body);
        }}
      >
        {create.error === null ? null : <Alert tone="danger">{create.error}</Alert>}
        <TextField
          label="New group name"
          value={newName}
          error={nameError}
          onChange={(e) => {
            setNewName(e.target.value);
          }}
        />
        <Button type="submit" busy={create.busy}>
          Add group
        </Button>
      </form>

      {groups.isPending ? <SkeletonRows label="Loading customer groups" /> : null}
      {groups.isError ? (
        isNotFound(groups.error) ? (
          <Empty title="Customer groups are not open to your role">
            Ask an owner to grant customer access.
          </Empty>
        ) : (
          <ErrorState
            error={groups.error}
            onRetry={() => {
              void groups.refetch();
            }}
          />
        )
      ) : null}
      {groups.isSuccess && groups.data.length === 0 ? (
        <Empty title="No groups yet">Add a group above to sort customers.</Empty>
      ) : null}

      {groups.isSuccess && groups.data.length > 0 ? (
        <ul className={s.list} aria-label="Customer groups">
          {groups.data.map((g) => (
            <GroupRow key={`${g.id}:${g.updatedAt}`} group={g} onSaved={refresh} />
          ))}
        </ul>
      ) : null}
    </Stack>
  );
}

function GroupRow({
  group,
  onSaved,
}: {
  readonly group: CustomerGroup;
  readonly onSaved: () => Promise<unknown>;
}) {
  const [name, setName] = useState(group.name);
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const archived = group.archivedAt !== null;

  const save = useCommand<null>(async (_, key) => {
    const built = buildGroupName(name);
    if (!built.ok) {
      setNameError(built.errors.get("name"));
      throw new Error("Check the highlighted fields.");
    }
    setNameError(undefined);
    await api("PATCH", `/v1/customers/groups/${encodeURIComponent(group.id)}`, {
      body: built.body,
      idempotencyKey: key,
    });
    await onSaved();
  });

  const toggle = useCommand<null>(async (_, key) => {
    await api("PATCH", `/v1/customers/groups/${encodeURIComponent(group.id)}`, {
      body: { archived: !archived },
      idempotencyKey: key,
    });
    await onSaved();
  });

  return (
    <li className={s.item}>
      <form
        className={s.search}
        onSubmit={(e) => {
          e.preventDefault();
          void save.submit(null);
        }}
      >
        <TextField
          label={`Name of group ${group.name}`}
          value={name}
          error={nameError}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
        <Button
          type="submit"
          variant="secondary"
          busy={save.busy}
          disabled={name.trim() === group.name}
        >
          Save name
        </Button>
      </form>
      <Row spread>
        {archived ? <Badge>Archived</Badge> : <Badge tone="accent">Active</Badge>}
        <Button
          variant="secondary"
          busy={toggle.busy}
          onClick={() => {
            void toggle.submit(null);
          }}
        >
          {archived ? "Restore" : "Archive"}
        </Button>
      </Row>
      {save.error === null ? null : <Alert tone="danger">{save.error}</Alert>}
      {toggle.error === null ? null : <Alert tone="danger">{toggle.error}</Alert>}
    </li>
  );
}
