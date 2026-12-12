"use client";

import { useQueryClient } from "@tanstack/react-query";
import Image from "next/image";
import { useEffect, useMemo, useState } from "react";

import { Alert, Button, ErrorState, Row, SkeletonRows, Stack } from "@/components/ui.tsx";
import { ApiError, api } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import {
  LOGO_TYPES,
  fileProblem,
  logoKeys,
  logoSrc,
  receiptFromFile,
  receiptPreview,
  uploadLogo,
  useLogo,
} from "@/lib/logo.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./branding.module.css";

import type { Logo, LogoVariant, ReceiptLogo } from "@/lib/logo.ts";

export function LogoEditor() {
  const { tenant } = useTenant();
  const logo = useLogo(tenant.tenantId);
  // Kept here: the editor remounts on every new version, and the message must survive that.
  const [notice, setNotice] = useState<string | null>(null);
  if (logo.isPending) return <SkeletonRows label="Loading logo" />;
  if (logo.isError)
    return (
      <ErrorState
        error={logo.error}
        onRetry={() => {
          void logo.refetch();
        }}
      />
    );
  const stored = logo.data;
  return (
    <Editor
      key={`${stored?.id ?? "new"}:${String(stored?.version ?? 0)}`}
      stored={stored}
      notice={notice}
      onNotice={setNotice}
    />
  );
}

/** What one variant shows: the stored image, a freshly uploaded one, or nothing. */
interface Slot {
  readonly key: string | null;
  /** Object URL of a file picked in this session; null shows the stored image. */
  readonly local: string | null;
}

function Editor({
  stored,
  notice,
  onNotice,
}: {
  stored: Logo | null;
  notice: string | null;
  onNotice: (message: string | null) => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const [light, setLight] = useState<Slot>({ key: stored?.light ?? null, local: null });
  const [dark, setDark] = useState<Slot>({ key: stored?.dark ?? null, local: null });
  const [receipt, setReceipt] = useState<ReceiptLogo | null>(stored?.receipt ?? null);
  const [printIt, setPrintIt] = useState(stored?.receipt !== null);

  // Object URLs hold the picked file in memory until revoked.
  useEffect(
    () => () => {
      if (light.local !== null) URL.revokeObjectURL(light.local);
    },
    [light.local],
  );
  useEffect(
    () => () => {
      if (dark.local !== null) URL.revokeObjectURL(dark.local);
    },
    [dark.local],
  );

  const body = {
    ...(stored === null ? {} : { version: stored.version }),
    light: light.key,
    dark: dark.key,
    receipt: printIt ? receipt : null,
  };
  const changed =
    stored === null
      ? light.key !== null || dark.key !== null
      : body.light !== stored.light ||
        body.dark !== stored.dark ||
        JSON.stringify(body.receipt) !== JSON.stringify(stored.receipt);

  const save = useCommand(
    async (b: typeof body, key: string) => {
      try {
        await api("PUT", "/v1/theming/logo", { body: b, idempotencyKey: key });
      } catch (e) {
        // A stale version: load what is stored now, so the next save starts from it.
        if (e instanceof ApiError && e.status === 409)
          await qc.invalidateQueries({ queryKey: logoKeys.logo(t) });
        throw e;
      }
      onNotice("Saved. Tills print the new receipt logo after their next sync.");
      await qc.invalidateQueries({ queryKey: logoKeys.logo(t) });
    },
    undefined,
    { keyed: true },
  );

  const edit = (fn: () => void) => {
    onNotice(null);
    save.clearError();
    fn();
  };

  return (
    <div className={s.split}>
      <Stack>
        {save.error === null ? null : <Alert tone="danger">{save.error}</Alert>}
        {notice === null ? null : <Alert tone="success">{notice}</Alert>}
        <VariantPicker
          variant="light"
          slot={light}
          version={stored?.version ?? 0}
          storedKey={stored?.light ?? null}
          onPicked={(slot, file) => {
            edit(() => {
              setLight(slot);
            });
            // The receipt raster comes from the light logo: dark ink on white paper.
            if (file !== null) {
              setPrintIt(true);
              void receiptFromFile(file).then(setReceipt, () => {
                setReceipt(null);
              });
            }
          }}
          onRemove={() => {
            edit(() => {
              setLight({ key: null, local: null });
              setReceipt(null);
            });
          }}
        />
        <VariantPicker
          variant="dark"
          slot={dark}
          version={stored?.version ?? 0}
          storedKey={stored?.dark ?? null}
          onPicked={(slot) => {
            edit(() => {
              setDark(slot);
            });
          }}
          onRemove={() => {
            edit(() => {
              setDark({ key: null, local: null });
            });
          }}
        />
        <div className={s.stickybar}>
          <Row spread>
            <span />
            <Button busy={save.busy} disabled={!changed} onClick={() => void save.submit(body)}>
              Save logos
            </Button>
          </Row>
        </div>
      </Stack>

      <Stack>
        <h2>Receipt</h2>
        <label className={s.switchRow}>
          <input
            type="checkbox"
            role="switch"
            className={s.switch}
            checked={printIt && receipt !== null}
            disabled={receipt === null}
            onChange={(e) => {
              edit(() => {
                setPrintIt(e.target.checked);
              });
            }}
          />
          Print the logo on receipts
        </label>
        {receipt === null ? (
          <p className="muted">Upload a light logo to print it at the top of receipts.</p>
        ) : (
          <ReceiptPreview receipt={receipt} />
        )}
        <p className="muted">
          Printers show one ink colour, so the logo is printed as dots. Bold, simple marks print
          best.
        </p>
      </Stack>
    </div>
  );
}

function VariantPicker({
  variant,
  slot,
  version,
  storedKey,
  onPicked,
  onRemove,
}: {
  variant: LogoVariant;
  slot: Slot;
  version: number;
  storedKey: string | null;
  onPicked: (slot: Slot, file: File | null) => void;
  onRemove: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const label = variant === "light" ? "Logo on light backgrounds" : "Logo on dark backgrounds";
  // The stored image route serves only what is saved; a fresh pick shows its object URL.
  const src =
    slot.local ?? (slot.key !== null && slot.key === storedKey ? logoSrc(variant, version) : null);

  const choose = async (file: File | undefined) => {
    if (file === undefined) return;
    const why = fileProblem(file);
    setProblem(why);
    if (why !== null) return;
    setBusy(true);
    try {
      const key = await uploadLogo(file, variant);
      onPicked({ key, local: URL.createObjectURL(file) }, variant === "light" ? file : null);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "The upload failed. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack>
      <h2>{label}</h2>
      <div className={variant === "light" ? s.logoLight : s.logoDark}>
        {src === null ? (
          <span className="muted">No logo yet</span>
        ) : (
          <Image
            unoptimized
            src={src}
            alt={`Current ${variant} logo`}
            width={320}
            height={160}
            className={s.logoImg}
          />
        )}
      </div>
      {problem === null ? null : <Alert tone="danger">{problem}</Alert>}
      <Row>
        <input
          type="file"
          accept={LOGO_TYPES.join(",")}
          aria-label={`${label}: choose a PNG, JPEG or WebP image under 2 MB`}
          disabled={busy}
          onChange={(e) => {
            void choose(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        {busy ? <span role="status">Uploading…</span> : null}
        {slot.key === null ? null : (
          <Button variant="ghost" disabled={busy} onClick={onRemove}>
            Remove logo
          </Button>
        )}
      </Row>
    </Stack>
  );
}

function ReceiptPreview({ receipt }: { receipt: ReceiptLogo }) {
  const src = useMemo(() => receiptPreview(receipt), [receipt]);
  return (
    <div className={s.paper}>
      <Image
        unoptimized
        src={src}
        alt="Receipt logo as the printer prints it"
        width={receipt.width}
        height={receipt.height}
        className={s.dots}
      />
    </div>
  );
}
