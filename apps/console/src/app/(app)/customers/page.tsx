"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useMemo, useState } from "react";

import {
  Alert,
  Badge,
  Button,
  Empty,
  ErrorState,
  LinkButton,
  Row,
  SelectField,
  SkeletonRows,
  Stack,
  TextField,
  styles,
} from "@/components/ui.tsx";
import { useDebounced } from "@/components/variant-picker.tsx";
import { ApiError, isNotFound } from "@/lib/api.ts";
import { contactText, useCustomers, useGroups, useLookup } from "@/lib/customers.ts";
import { useReturnFocus } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import { CustomerCreateDialog } from "./customer-create-dialog.tsx";
import s from "./customers.module.css";

import type { CustomerSummary } from "@/lib/customers.ts";

type Mode = "name" | "phone" | "email";

const MODE_LABEL: Readonly<Record<Mode, string>> = {
  name: "Name",
  phone: "Phone",
  email: "Email",
};

const SEARCH_LABEL: Readonly<Record<Mode, string>> = {
  name: "Search by name",
  phone: "Phone number, exact",
  email: "Email, exact",
};

export default function CustomersPage() {
  return (
    <Suspense fallback={<SkeletonRows label="Loading customers" />}>
      <CustomersView />
    </Suspense>
  );
}

function CustomersView() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  // Tab lives in the URL (no personal data in it). Phone and email never reach the URL: they go in POST /lookup.
  const duplicates = params.get("duplicates") === "true";

  const [mode, setMode] = useState<Mode>("name");
  const [text, setText] = useState("");
  const [groupId, setGroupId] = useState("");
  const [creating, setCreating] = useState(false);
  const focus = useReturnFocus();
  // Mode and text settle together, so a name typed before a mode switch never goes out as a phone lookup.
  const settled = useDebounced(`${mode}:${text.trim()}`, 250);
  const termMode = settled.slice(0, settled.indexOf(":")) as Mode;
  const term = settled.slice(settled.indexOf(":") + 1);

  const groups = useGroups(t);
  const groupName = useMemo(
    () => new Map((groups.data ?? []).map((g) => [g.id, g.name] as const)),
    [groups.data],
  );
  const list = useCustomers(t, { q: termMode === "name" ? term : "", groupId, duplicates });
  const rows = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const lookup = useLookup(
    t,
    termMode === "email" ? "email" : "phone",
    termMode === "name" ? "" : term,
  );

  const setTab = (dup: boolean) => {
    router.replace(dup ? `${pathname}?duplicates=true` : pathname);
  };

  const showLookup = mode !== "name";
  const lookupHit: CustomerSummary[] = lookup.data === undefined ? [] : [lookup.data];

  return (
    <Stack>
      <Row spread>
        <h1>Customers</h1>
        <div className={s.actions}>
          <LinkButton variant="secondary" href="/customers/groups">
            Groups
          </LinkButton>
          <LinkButton variant="secondary" href="/customers/campaigns">
            Campaigns
          </LinkButton>
          <Button
            onClick={(e) => {
              focus.remember(e.currentTarget);
              setCreating(true);
            }}
          >
            Add customer
          </Button>
        </div>
      </Row>

      <div className={s.tabs} role="tablist" aria-label="Customer views">
        {[
          { id: "all", label: "All customers", selected: !duplicates, dup: false },
          { id: "dup", label: "Possible duplicates", selected: duplicates, dup: true },
        ].map((tab) => (
          <button
            key={tab.id}
            id={`customers-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={tab.selected}
            aria-controls="customers-panel"
            className={s.tab}
            onClick={() => {
              setTab(tab.dup);
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className={s.search} role="group" aria-label="Find customers">
        <SelectField
          label="Search by"
          value={mode}
          options={(Object.keys(MODE_LABEL) as Mode[]).map((m) => ({
            value: m,
            label: MODE_LABEL[m],
          }))}
          onChange={(e) => {
            setMode(e.target.value as Mode);
            setText("");
          }}
        />
        <TextField
          label={SEARCH_LABEL[mode]}
          type={mode === "phone" ? "tel" : "search"}
          autoComplete="off"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
        {mode === "name" ? (
          <SelectField
            label="Group"
            value={groupId}
            options={[
              { value: "", label: "All groups" },
              ...(groups.data ?? [])
                .filter((g) => g.archivedAt === null)
                .map((g) => ({ value: g.id, label: g.name })),
            ]}
            onChange={(e) => {
              setGroupId(e.target.value);
            }}
          />
        ) : null}
      </div>

      <div
        id="customers-panel"
        role="tabpanel"
        aria-labelledby={duplicates ? "customers-tab-dup" : "customers-tab-all"}
      >
        {showLookup ? (
          <LookupResult
            term={termMode === "name" ? "" : term}
            pending={lookup.isFetching}
            error={lookup.error}
            hits={lookupHit}
            groupName={groupName}
          />
        ) : (
          <NameResults
            rows={rows}
            groupName={groupName}
            pending={list.isPending}
            error={list.error}
            hasNext={list.hasNextPage}
            fetchingNext={list.isFetchingNextPage}
            duplicates={duplicates}
            filtered={term !== "" || groupId !== ""}
            onRetry={() => {
              void list.refetch();
            }}
            onMore={() => {
              void list.fetchNextPage();
            }}
            searched={list.isSuccess}
          />
        )}
      </div>

      {creating ? (
        <CustomerCreateDialog
          onClose={() => {
            setCreating(false);
            focus.restore();
          }}
          onCreated={(id) => {
            router.push(`/customers/${id}` as never);
          }}
        />
      ) : null}
    </Stack>
  );
}

function NameResults({
  rows,
  groupName,
  pending,
  error,
  hasNext,
  fetchingNext,
  duplicates,
  filtered,
  searched,
  onRetry,
  onMore,
}: {
  readonly rows: readonly CustomerSummary[];
  readonly groupName: ReadonlyMap<string, string>;
  readonly pending: boolean;
  readonly error: unknown;
  readonly hasNext: boolean;
  readonly fetchingNext: boolean;
  readonly duplicates: boolean;
  readonly filtered: boolean;
  readonly searched: boolean;
  readonly onRetry: () => void;
  readonly onMore: () => void;
}) {
  if (pending) return <SkeletonRows label="Loading customers" />;
  if (error !== null && error !== undefined) {
    return isNotFound(error) ? (
      <Empty title="Customers are not open to your role">
        Ask an owner to grant customer access.
      </Empty>
    ) : (
      <ErrorState error={error} onRetry={onRetry} />
    );
  }
  if (rows.length === 0 && searched)
    return (
      <Empty
        title={
          duplicates
            ? "No possible duplicates"
            : filtered
              ? "No customers match"
              : "No customers yet"
        }
      >
        {duplicates
          ? "Duplicates appear when two records share a phone or email."
          : "Add a customer, or they appear when a terminal creates one."}
      </Empty>
    );
  return (
    <Stack>
      {rows.length === 0 ? null : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">Customers, most recently changed first</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Group</th>
                <th scope="col">Contact</th>
                <th scope="col" className={s.nowrap}>
                  Last changed
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <CustomerRow key={c.id} c={c} groupName={groupName} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {hasNext ? (
        <Button variant="secondary" busy={fetchingNext} onClick={onMore}>
          Load more
        </Button>
      ) : null}
    </Stack>
  );
}

function LookupResult({
  term,
  pending,
  error,
  hits,
  groupName,
}: {
  readonly term: string;
  readonly pending: boolean;
  readonly error: unknown;
  readonly hits: readonly CustomerSummary[];
  readonly groupName: ReadonlyMap<string, string>;
}) {
  if (term === "") return <Empty title="Type a phone or email">The match must be exact.</Empty>;
  if (pending && hits.length === 0) return <SkeletonRows label="Looking up the customer" />;
  if (error instanceof ApiError && error.status === 422)
    return <Alert tone="danger">Check the phone number or email and try again.</Alert>;
  if (isNotFound(error))
    return (
      <Empty title="No customer matches">Check the exact spelling of the phone or email.</Empty>
    );
  if (error !== null && error !== undefined) return <ErrorState error={error} />;
  return hits.length === 0 ? null : (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <caption className="sr-only">Customer found by exact match</caption>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Group</th>
            <th scope="col">Contact</th>
            <th scope="col" className={s.nowrap}>
              Last changed
            </th>
          </tr>
        </thead>
        <tbody>
          {hits.map((c) => (
            <CustomerRow key={c.id} c={c} groupName={groupName} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CustomerRow({
  c,
  groupName,
}: {
  readonly c: CustomerSummary;
  readonly groupName: ReadonlyMap<string, string>;
}) {
  return (
    <tr>
      <th scope="row">
        <Link href={`/customers/${c.id}`}>{c.displayName}</Link>
        {c.possibleDuplicateOf === null ? null : (
          <>
            {" "}
            <Badge tone="warning">Possible duplicate</Badge>
          </>
        )}
        {c.mergedInto === null ? null : (
          <>
            {" "}
            <Badge>Merged</Badge>
          </>
        )}
      </th>
      <td>{c.groupId === null ? "No group" : (groupName.get(c.groupId) ?? "Group")}</td>
      <td>{contactText(c)}</td>
      <td className={s.nowrap}>{c.updatedAt.slice(0, 10)}</td>
    </tr>
  );
}
