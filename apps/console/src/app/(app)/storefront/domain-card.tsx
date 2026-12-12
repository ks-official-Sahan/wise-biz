"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Alert, Badge, Button, Card, Row, Stack, TextField } from "@/components/ui.tsx";
import { useCommand } from "@/lib/command.ts";
import {
  domainStatus,
  fieldErrors,
  formFromSite,
  isDnsPending,
  problemDetail,
  isStale,
  reloadSite,
  saveSite,
  storefrontKeys,
  toPutSite,
  verifyDomain,
} from "@/lib/storefront.ts";

import s from "./storefront.module.css";

import type { PutSite, SiteDto } from "@/lib/storefront.ts";

/** Custom domain: the name, the DNS records to publish, and a check. Remounted by key when the saved version changes. */
export function DomainCard({
  t,
  site,
  onStale,
}: {
  readonly t: string;
  readonly site: SiteDto | null;
  /** Someone saved first: the store was reloaded; the argument is the version now held. */
  readonly onStale: (version: number) => void;
}) {
  const qc = useQueryClient();
  const [domain, setDomain] = useState(site?.customDomain ?? "");
  const [error, setError] = useState<string | undefined>(undefined);
  const [pending, setPending] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const save = useCommand<PutSite>(async (body, key) => {
    setError(undefined);
    try {
      qc.setQueryData(storefrontKeys.site(t), await saveSite(body, site?.version ?? 0, key));
    } catch (err) {
      if (isStale(err)) {
        onStale(await reloadSite(qc, t));
        return;
      }
      setError(fieldErrors(err).get("customDomain"));
      throw err;
    }
  });
  const check = useCommand<null>(async (_, key) => {
    setPending(null);
    try {
      qc.setQueryData(storefrontKeys.site(t), await verifyDomain(key));
    } catch (err) {
      // Not published yet is a status to show, not a failure.
      if (!isDnsPending(err)) throw err;
      setPending(problemDetail(err, "The DNS record is not there yet. Check again later."));
    }
  });
  const status = site === null ? null : domainStatus(site);
  const busy = save.busy || check.busy;

  return (
    <Card>
      <div className={s.sections}>
        <form
          className={s.form}
          onSubmit={(e) => {
            e.preventDefault();
            if (site === null) return;
            void save.submit(toPutSite({ ...formFromSite(site), customDomain: domain }));
          }}
        >
          <h2>Custom domain</h2>
          {save.error === null ? null : <Alert tone="danger">{save.error}</Alert>}
          <TextField
            large
            label="Domain"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="shop.example.com"
            value={domain}
            disabled={busy || site === null}
            help={
              site === null
                ? "Save your store first, then add a domain."
                : "Leave empty to use the store address only."
            }
            error={error}
            onChange={(e) => {
              setDomain(e.target.value);
            }}
          />
          <div>
            <Button
              type="submit"
              variant="secondary"
              busy={save.busy}
              disabled={busy || site === null}
            >
              Save domain
            </Button>
          </div>
        </form>
        {site?.customDomain === null || site === null ? null : (
          <Stack>
            <Row spread>
              <span className={s.label}>Domain status</span>
              <Badge tone={site.domainVerified ? "accent" : "warning"}>{status}</Badge>
            </Row>
            <div className={s.tableWrap}>
              <table className={s.table}>
                <caption className={s.sr}>DNS records to publish at your DNS host</caption>
                <thead>
                  <tr>
                    <th scope="col">Type</th>
                    <th scope="col">Name</th>
                    <th scope="col">Value</th>
                    <th scope="col">
                      <span className={s.sr}>Copy</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {site.dnsRecords.map((r) => (
                    <tr key={`${r.type}-${r.name}`}>
                      <td>{r.type}</td>
                      <td className={s.mono}>{r.name}</td>
                      <td className={s.mono}>{r.value}</td>
                      <td>
                        <Button
                          variant="ghost"
                          aria-label={`Copy ${r.type} value for ${r.name}`}
                          onClick={() => {
                            navigator.clipboard
                              .writeText(r.value)
                              .then(
                                () => {
                                  setCopied(r.name);
                                },
                                () => {
                                  setCopied(null);
                                },
                              )
                              .catch(() => {
                                setCopied(null);
                              });
                          }}
                        >
                          Copy
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p role="status" className={s.help}>
              {copied === null ? "" : `Copied the value for ${copied}.`}
            </p>
            <p className={s.help}>
              Root domains (example.com) need ALIAS/ANAME or CNAME flattening at your DNS host.
            </p>
            {check.error === null ? null : <Alert tone="danger">{check.error}</Alert>}
            {pending === null ? null : (
              <p role="status" className={s.help}>
                {pending}
              </p>
            )}
            {site.domainVerified ? null : (
              <div>
                <Button
                  variant="secondary"
                  busy={check.busy}
                  disabled={busy}
                  onClick={() => {
                    void check.submit(null);
                  }}
                >
                  Check DNS
                </Button>
              </div>
            )}
          </Stack>
        )}
      </div>
    </Card>
  );
}
