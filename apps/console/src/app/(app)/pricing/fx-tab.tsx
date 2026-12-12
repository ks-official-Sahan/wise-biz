"use client";

import { useQueryClient } from "@tanstack/react-query";
import { isCurrency } from "@wise-biz/money";
import { useState } from "react";

import {
  Alert,
  Badge,
  Button,
  Dialog,
  Empty,
  ErrorState,
  Row,
  SkeletonRows,
  Stack,
  TextField,
  styles,
} from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import {
  fromLocalInput,
  fxExpired,
  newId,
  parseFxRate,
  pricingKeys,
  useFxRates,
} from "@/lib/pricing.ts";
import { useAttemptKey } from "@/lib/procurement.ts";
import { useProfile } from "@/lib/queries.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./pricing.module.css";

import type { SubmitEvent } from "react";

const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function FxTab() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const rates = useFxRates(t);
  const currency = useProfile(t).data?.currency ?? "";
  const [open, setOpen] = useState(false);
  // Read once per fetch so the badge matches the list it labels.
  const now = rates.dataUpdatedAt;
  return (
    <Stack>
      <Row spread>
        <p className={styles.muted}>
          Tills take foreign cash at these rates. Change is given in {currency || "your currency"}.
          A rate replaces the last one for its pair from its start time. Tills ignore a rate older
          than 7 days, so record a fresh one each week.
        </p>
        <Button
          disabled={currency === ""}
          onClick={() => {
            setOpen(true);
          }}
        >
          Record rate
        </Button>
      </Row>
      {rates.isPending ? <SkeletonRows label="Loading FX rates" rows={3} /> : null}
      {rates.isError ? (
        <ErrorState
          error={rates.error}
          onRetry={() => {
            void rates.refetch();
          }}
        />
      ) : null}
      {rates.data?.length === 0 ? (
        <Empty title="No FX rates">Tills take cash in {currency || "your currency"} only.</Empty>
      ) : null}
      {rates.data !== undefined && rates.data.length > 0 ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">FX rates in force</caption>
            <thead>
              <tr>
                <th scope="col">Currency</th>
                <th scope="col" className={s.num}>
                  Rate
                </th>
                <th scope="col">In force since</th>
                <th scope="col">Source</th>
              </tr>
            </thead>
            <tbody>
              {rates.data.map((r) => (
                <tr key={r.id}>
                  <th scope="row">{r.base}</th>
                  <td className={s.num}>
                    1 {r.base} = {r.rate} {r.quote}
                  </td>
                  <td>
                    {when.format(new Date(r.validFrom))}
                    {fxExpired(r.validFrom, now) ? (
                      <>
                        {" "}
                        <Badge tone="warning">Expired: tills ignore it</Badge>
                      </>
                    ) : null}
                  </td>
                  <td>
                    <Badge>{r.source === "manual" ? "Manual" : "Rate feed"}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {open && currency !== "" ? (
        <FxDialog
          currency={currency}
          onClose={() => {
            setOpen(false);
          }}
        />
      ) : null}
    </Stack>
  );
}

function FxDialog({ currency, onClose }: { currency: string; onClose: () => void }) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const keyFor = useAttemptKey();
  const [base, setBase] = useState("");
  const [rate, setRate] = useState("");
  const [starts, setStarts] = useState("");
  // One id per dialog: a retry after a lost response replays instead of recording twice.
  const [draftId] = useState(newId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [baseError, setBaseError] = useState<string | undefined>();
  const [rateError, setRateError] = useState<string | undefined>();

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const code = base.trim().toUpperCase();
    const parsed = parseFxRate(rate);
    const badBase = !isCurrency(code)
      ? "Enter a currency code like EUR or GBP."
      : code === currency
        ? `Pick a currency other than ${currency}.`
        : undefined;
    setBaseError(badBase);
    setRateError("error" in parsed ? parsed.error : undefined);
    if (badBase !== undefined || "error" in parsed) return;
    setBusy(true);
    setError(null);
    try {
      const validFrom = fromLocalInput(starts);
      const body = {
        id: draftId,
        base: code,
        quote: currency,
        rate: parsed.rate,
        ...(validFrom === null ? {} : { validFrom }),
      };
      await api("POST", "/v1/pricing/fx-rates", {
        body,
        idempotencyKey: keyFor(`POST /v1/pricing/fx-rates|${JSON.stringify(body)}`),
      });
      await qc.invalidateQueries({ queryKey: pricingKeys.fx(t) });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Saving failed.");
    } finally {
      setBusy(false);
    }
  }

  const unit = base.trim().toUpperCase() || "unit";
  return (
    <Dialog open title="Record FX rate" onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          void submit(e);
        }}
      >
        {error === null ? null : <Alert tone="danger">{error}</Alert>}
        <div className={s.grid}>
          <TextField
            label="Foreign currency"
            required
            maxLength={3}
            autoCapitalize="characters"
            autoComplete="off"
            value={base}
            error={baseError}
            onChange={(e) => {
              setBase(e.target.value.toUpperCase());
            }}
          />
          <TextField
            label={`${currency} per ${unit}`}
            required
            inputMode="decimal"
            value={rate}
            error={rateError}
            help={`1 ${unit} = this many ${currency}.`}
            onChange={(e) => {
              setRate(e.target.value);
            }}
          />
        </div>
        <TextField
          label="Starts"
          type="datetime-local"
          value={starts}
          help="Leave empty to start now. A later start shows here once it takes effect."
          onChange={(e) => {
            setStarts(e.target.value);
          }}
        />
        <Row spread>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" busy={busy}>
            Record rate
          </Button>
        </Row>
      </form>
    </Dialog>
  );
}
