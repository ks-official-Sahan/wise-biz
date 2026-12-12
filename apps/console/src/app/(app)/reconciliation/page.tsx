"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Fragment, useMemo, useRef, useState } from "react";

import {
  Alert,
  Badge,
  Button,
  Empty,
  ErrorState,
  Stack,
  SkeletonRows,
  TextField,
  styles,
} from "@/components/ui.tsx";
import { isNotFound } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import { useReturnFocus } from "@/lib/procurement.ts";
import {
  RECON_KIND_LABEL,
  RECON_NOTE_MAX,
  countText,
  dayShift,
  differenceMinor,
  differenceText,
  buildResolveNote,
  isAlreadyResolved,
  isDay,
  issueAmountText,
  lastImportedText,
  reconKeys,
  resolveIssue,
  useReconDay,
  useReconIssues,
  utcYesterday,
  whenText,
  withoutIssue,
} from "@/lib/reconciliation.ts";
import { useTenant } from "@/lib/tenant.tsx";

import rec from "./reconciliation.module.css";

import type { ReconIssue, ReconIssuePage, ReconStatus, ResolveArg } from "@/lib/reconciliation.ts";
import type { InfiniteData } from "@tanstack/react-query";
import type { SubmitEvent } from "react";

const TABS: readonly { readonly id: ReconStatus; readonly label: string }[] = [
  { id: "open", label: "Open" },
  { id: "resolved", label: "Resolved" },
];

export default function ReconciliationPage() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const [day, setDay] = useState(() => utcYesterday(new Date()));
  const dayOk = isDay(day);
  const report = useReconDay(t, day);

  const [tab, setTab] = useState<ReconStatus>("open");
  const issues = useReconIssues(t, tab);
  const rows = useMemo(() => issues.data?.pages.flatMap((pg) => pg.items) ?? [], [issues.data]);

  const [openId, setOpenId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [noteError, setNoteError] = useState<string | undefined>(undefined);
  const focus = useReturnFocus();
  const listRef = useRef<HTMLDivElement>(null);

  // One mutation at a time (useCommand guards double submit). The key follows the request until it succeeds, so a
  // retry of the same note replays on the server. Optimistic removal from Open; rollback on failure.
  const resolve = useCommand<ResolveArg>(
    async (arg, key) => {
      const openKey = reconKeys.issues(t, "open");
      await qc.cancelQueries({ queryKey: openKey });
      const prev = qc.getQueryData<InfiniteData<ReconIssuePage>>(openKey);
      qc.setQueryData(openKey, withoutIssue(prev, arg.id));
      try {
        await resolveIssue(arg, key);
      } catch (err) {
        if (isAlreadyResolved(err)) {
          void qc.invalidateQueries({ queryKey: reconKeys.all(t) });
          throw new Error("Already resolved. It has left the Open list.", { cause: err });
        }
        qc.setQueryData(openKey, prev);
        throw err;
      }
      void qc.invalidateQueries({ queryKey: reconKeys.all(t) });
    },
    () => {
      setOpenId(null);
      setNote("");
      setNoteError(undefined);
      listRef.current?.focus();
    },
    { keyed: true },
  );

  const changeDay = (next: string) => {
    setDay(next);
    setOpenId(null);
    resolve.clearError();
  };

  const closeForm = () => {
    setOpenId(null);
    setNote("");
    setNoteError(undefined);
    focus.restore();
  };

  const submit = (e: SubmitEvent<HTMLFormElement>, row: ReconIssue) => {
    e.preventDefault();
    const built = buildResolveNote(note);
    if (!built.ok) {
      setNoteError(built.error);
      return;
    }
    setNoteError(undefined);
    void resolve.submit({ id: row.id, note: built.note, version: row.version });
  };

  const data = report.data;
  const notOpen =
    (report.isError && isNotFound(report.error)) || (issues.isError && isNotFound(issues.error));

  return (
    <Stack>
      <h1>Reconciliation</h1>
      <p className={styles.muted}>
        Checks each day&apos;s captured payments and refunds against the gateway settlement file.
        Days are UTC.
      </p>

      <div className={rec.dayRow}>
        <Button
          variant="secondary"
          onClick={() => {
            if (dayOk) changeDay(dayShift(day, -1));
          }}
        >
          Previous day
        </Button>
        <TextField
          large
          label="Settlement day (UTC)"
          type="date"
          value={day}
          error={dayOk ? undefined : "Pick a valid day."}
          onChange={(e) => {
            changeDay(e.target.value);
          }}
        />
        <Button
          variant="secondary"
          onClick={() => {
            if (dayOk) changeDay(dayShift(day, 1));
          }}
        >
          Next day
        </Button>
      </div>

      {notOpen ? (
        <Empty title="Reconciliation is not open to your role">
          Ask an owner to grant payments access.
        </Empty>
      ) : null}

      {!notOpen && dayOk && report.isPending ? <SkeletonRows label="Loading settlement" /> : null}
      {report.isError && !notOpen ? (
        <ErrorState
          error={report.error}
          onRetry={() => {
            void report.refetch();
          }}
        />
      ) : null}

      {data !== undefined ? (
        <section aria-labelledby="recon-summary-heading">
          <h2 id="recon-summary-heading">Settlement for {data.day}</h2>
          <p className={rec.muted}>{lastImportedText(data.lastImportedAt)}</p>
          {data.currencies.length === 0 ? (
            <Empty title="No settlement imported for this day">
              Import the gateway settlement file for this day, then check again.
            </Empty>
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <caption className="sr-only">Captured against settled, by currency</caption>
                <thead>
                  <tr>
                    <th scope="col">Currency</th>
                    <th scope="col" className={rec.num}>
                      Captured
                    </th>
                    <th scope="col" className={rec.num}>
                      Settled
                    </th>
                    <th scope="col">Difference</th>
                    <th scope="col" className={rec.num}>
                      Refunds settled
                    </th>
                    <th scope="col" className={rec.num}>
                      Open issues
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.currencies.map((row) => {
                    const diff = differenceMinor(row) !== 0;
                    return (
                      <tr key={row.currency}>
                        <th scope="row">{row.currency}</th>
                        <td className={rec.num}>
                          {issueAmountText(row.captured.minor, row.currency)}
                          <div className={rec.muted}>
                            {countText(row.captured.count, "payment")}
                          </div>
                        </td>
                        <td className={rec.num}>
                          {issueAmountText(row.settled.minor, row.currency)}
                          <div className={rec.muted}>{countText(row.settled.count, "payment")}</div>
                        </td>
                        <td className={diff ? rec.diff : undefined}>
                          {diff ? (
                            <Badge tone="warning">{differenceText(row)}</Badge>
                          ) : (
                            differenceText(row)
                          )}
                        </td>
                        <td className={rec.num}>
                          {issueAmountText(row.refundsSettledMinor, row.currency)}
                        </td>
                        <td className={rec.num}>{String(row.issuesOpen)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      <section aria-labelledby="recon-issues-heading">
        <h2 id="recon-issues-heading">Issues</h2>
        <div className={rec.tabs} role="tablist" aria-label="Issue status">
          {TABS.map((x) => (
            <button
              key={x.id}
              id={`recon-tab-${x.id}`}
              type="button"
              role="tab"
              aria-selected={tab === x.id}
              aria-controls="recon-issues-panel"
              className={rec.tab}
              onClick={() => {
                setTab(x.id);
                setOpenId(null);
                resolve.clearError();
              }}
            >
              {x.label}
            </button>
          ))}
        </div>

        <div
          id="recon-issues-panel"
          role="tabpanel"
          aria-labelledby={`recon-tab-${tab}`}
          ref={listRef}
          tabIndex={-1}
        >
          {resolve.error !== null ? <Alert tone="danger">{resolve.error}</Alert> : null}
          {issues.isPending ? <SkeletonRows label="Loading issues" /> : null}
          {issues.isError && !notOpen ? (
            <ErrorState
              error={issues.error}
              onRetry={() => {
                void issues.refetch();
              }}
            />
          ) : null}
          {issues.isSuccess && rows.length === 0 ? (
            <Empty title={tab === "open" ? "No open issues" : "No resolved issues"}>
              Issues appear when a settlement file does not match the captured payments.
            </Empty>
          ) : null}

          {rows.length > 0 ? (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <caption className="sr-only">
                  {tab === "open" ? "Open" : "Resolved"} reconciliation issues, newest first
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Issue</th>
                    <th scope="col" className={rec.num}>
                      Expected
                    </th>
                    <th scope="col" className={rec.num}>
                      Settled
                    </th>
                    <th scope="col">{tab === "open" ? "Opened" : "Resolved"}</th>
                    <th scope="col">{tab === "open" ? "Action" : "Note"}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const formOpen = tab === "open" && openId === r.id;
                    return (
                      <Fragment key={r.id}>
                        <tr>
                          <th scope="row">
                            {RECON_KIND_LABEL[r.kind]}
                            <div className={rec.muted}>Ref {r.subjectId.slice(0, 8)}…</div>
                          </th>
                          <td className={rec.num}>
                            {issueAmountText(r.expectedMinor, r.currency)}
                          </td>
                          <td className={rec.num}>{issueAmountText(r.settledMinor, r.currency)}</td>
                          {tab === "open" ? (
                            <>
                              <td>{whenText(r.createdAt)}</td>
                              <td>
                                <Button
                                  variant="secondary"
                                  aria-expanded={formOpen}
                                  aria-controls={formOpen ? `recon-form-${r.id}` : undefined}
                                  onClick={(e) => {
                                    focus.remember(e.currentTarget);
                                    setOpenId(r.id);
                                    setNote("");
                                    setNoteError(undefined);
                                    resolve.clearError();
                                  }}
                                >
                                  Resolve issue
                                </Button>
                              </td>
                            </>
                          ) : (
                            <>
                              <td>{r.resolvedAt === null ? "" : whenText(r.resolvedAt)}</td>
                              <td>{r.note ?? ""}</td>
                            </>
                          )}
                        </tr>
                        {formOpen ? (
                          <tr>
                            <td colSpan={5}>
                              <form
                                id={`recon-form-${r.id}`}
                                className={rec.form}
                                aria-label={`Resolve ${RECON_KIND_LABEL[r.kind]}`}
                                onSubmit={(e) => {
                                  submit(e, r);
                                }}
                              >
                                <div className={styles.field}>
                                  <label className={styles.label} htmlFor={`recon-note-${r.id}`}>
                                    Resolution note (required)
                                  </label>
                                  <textarea
                                    id={`recon-note-${r.id}`}
                                    className={rec.textarea}
                                    rows={3}
                                    maxLength={RECON_NOTE_MAX}
                                    value={note}
                                    aria-invalid={noteError !== undefined || undefined}
                                    aria-describedby={`recon-note-${r.id}-count${noteError === undefined ? "" : ` recon-note-${r.id}-error`}`}
                                    onChange={(e) => {
                                      setNote(e.target.value);
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === "Escape") closeForm();
                                    }}
                                  />
                                  <p id={`recon-note-${r.id}-count`} className={rec.counter}>
                                    {`${String(note.length)} of ${String(RECON_NOTE_MAX)} characters`}
                                  </p>
                                  <div aria-live="polite">
                                    {noteError === undefined ? null : (
                                      <p id={`recon-note-${r.id}-error`} className={styles.error}>
                                        <span aria-hidden>!</span>
                                        {noteError}
                                      </p>
                                    )}
                                  </div>
                                </div>
                                <div className={rec.actions}>
                                  <Button type="submit" busy={resolve.busy}>
                                    Save resolution
                                  </Button>
                                  <Button variant="ghost" onClick={closeForm}>
                                    Cancel
                                  </Button>
                                </div>
                              </form>
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}

          {issues.hasNextPage ? (
            <Button
              variant="secondary"
              busy={issues.isFetchingNextPage}
              onClick={() => {
                void issues.fetchNextPage();
              }}
            >
              Load more
            </Button>
          ) : null}
        </div>
      </section>
    </Stack>
  );
}
