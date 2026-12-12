"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import {
  Alert,
  Button,
  ErrorState,
  Row,
  SkeletonRows,
  Stack,
  TextField,
  cx,
} from "@/components/ui.tsx";
import { ApiError, api } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import { CUSTOM_FAMILY, fontKeys, fontProblem, fontSrc, uploadFont, useFont } from "@/lib/font.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./branding.module.css";

import type { Font } from "@/lib/font.ts";

export function FontEditor() {
  const { tenant } = useTenant();
  const font = useFont(tenant.tenantId);
  // Kept here: the editor remounts on every new version, and the message must survive that.
  const [notice, setNotice] = useState<string | null>(null);
  if (font.isPending) return <SkeletonRows label="Loading font" />;
  if (font.isError)
    return (
      <ErrorState
        error={font.error}
        onRetry={() => {
          void font.refetch();
        }}
      />
    );
  const stored = font.data;
  return (
    <Editor
      key={`${stored?.id ?? "new"}:${String(stored?.version ?? 0)}`}
      stored={stored}
      notice={notice}
      onNotice={setNotice}
    />
  );
}

/** The font the preview shows: the bytes picked in this session, or the saved file's URL. */
type Source = ArrayBuffer | string;

function Editor({
  stored,
  notice,
  onNotice,
}: {
  stored: Font | null;
  notice: string | null;
  onNotice: (message: string | null) => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const [key, setKey] = useState<string | null>(stored?.key ?? null);
  const [picked, setPicked] = useState<ArrayBuffer | null>(null);
  const [name, setName] = useState(stored?.name ?? "");
  // Never pre-ticked: every save of a font restates who confirmed the licence.
  const [licence, setLicence] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<Source | null>(null);

  const source: Source | null =
    picked ??
    (key !== null && stored !== null && key === stored.key ? fontSrc(stored.version) : null);

  // Registers the font under the one fixed family; the sample switches only once it has loaded.
  useEffect(() => {
    if (source === null) return;
    const face = new FontFace(
      CUSTOM_FAMILY,
      typeof source === "string" ? `url(${source})` : source,
    );
    let live = true;
    face.load().then(
      (f) => {
        if (!live) return;
        document.fonts.add(f);
        setLoaded(source);
      },
      () => {
        if (live) setProblem("This font could not be read. Try another font file.");
      },
    );
    return () => {
      live = false;
      document.fonts.delete(face);
    };
  }, [source]);

  const trimmed = name.trim();
  const body = {
    ...(stored === null ? {} : { version: stored.version }),
    key,
    name: key === null ? null : trimmed,
    ...(key === null ? {} : { licenceConfirmed: licence }),
  };
  const changed =
    stored === null
      ? key !== null
      : key !== stored.key || (key !== null && trimmed !== stored.name);
  const nameError =
    key !== null && trimmed === "" ? "Name the font, for example its family name." : undefined;
  const ready = changed && (key === null || (trimmed !== "" && licence));

  const save = useCommand(
    async (b: typeof body, idempotencyKey: string) => {
      try {
        await api("PUT", "/v1/theming/font", { body: b, idempotencyKey });
      } catch (e) {
        // A stale version: load what is stored now, so the next save starts from it.
        if (e instanceof ApiError && e.status === 409)
          await qc.invalidateQueries({ queryKey: fontKeys.font(t) });
        throw e;
      }
      onNotice(b.key === null ? "Removed. Body text uses the theme font again." : "Saved.");
      await qc.invalidateQueries({ queryKey: fontKeys.font(t) });
    },
    undefined,
    { keyed: true },
  );

  const edit = (fn: () => void) => {
    onNotice(null);
    save.clearError();
    fn();
  };

  const choose = async (file: File | undefined) => {
    if (file === undefined) return;
    const why = await fontProblem(file);
    setProblem(why);
    if (why !== null) return;
    setBusy(true);
    try {
      const [k, bytes] = await Promise.all([uploadFont(file), file.arrayBuffer()]);
      edit(() => {
        setKey(k);
        setPicked(bytes);
        setLicence(false);
        if (trimmed === "") setName(file.name.replace(/\.(woff2|ttf|otf)$/i, "").slice(0, 60));
      });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "The upload failed. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.split}>
      <Stack>
        {save.error === null ? null : <Alert tone="danger">{save.error}</Alert>}
        {notice === null ? null : <Alert tone="success">{notice}</Alert>}
        {problem === null ? null : <Alert tone="danger">{problem}</Alert>}
        <h2>Body font</h2>
        <p className="muted">
          Replaces the theme&apos;s body font. Prices keep the theme&apos;s number font so digits
          stay aligned.
        </p>
        <Row>
          <input
            type="file"
            accept=".woff2,.ttf,.otf,font/woff2,font/ttf,font/otf"
            aria-label="Choose a WOFF2, TTF or OTF font file under 2 MB"
            disabled={busy}
            onChange={(e) => {
              void choose(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {busy ? <span role="status">Uploading…</span> : null}
          {key === null ? null : (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                edit(() => {
                  setKey(null);
                  setPicked(null);
                  setProblem(null);
                });
              }}
            >
              Remove font
            </Button>
          )}
        </Row>
        {key === null ? null : (
          <>
            <TextField
              label="Font name"
              required
              maxLength={60}
              value={name}
              error={nameError}
              onChange={(e) => {
                edit(() => {
                  setName(e.target.value);
                });
              }}
            />
            <label className={s.licence}>
              <input
                type="checkbox"
                checked={licence}
                onChange={(e) => {
                  edit(() => {
                    setLicence(e.target.checked);
                  });
                }}
              />
              <span>
                I confirm our licence lets us use this font in apps, on the web and on receipts. We
                record who confirmed it and when.
              </span>
            </label>
          </>
        )}
        <div className={s.stickybar}>
          <Row spread>
            <span />
            <Button
              busy={save.busy}
              disabled={!ready || busy}
              onClick={() => void save.submit(body)}
            >
              {key === null && stored !== null && stored.key !== null ? "Remove font" : "Save font"}
            </Button>
          </Row>
        </div>
      </Stack>

      <Stack>
        <h2>Preview</h2>
        <div className={cx(s.fontSample, source !== null && loaded === source && s.fontCustom)}>
          <p>Fresh bread, warm coffee and a friendly till.</p>
          <p>The quick brown fox jumps over the lazy dog.</p>
        </div>
        {source === null ? (
          <p className="muted">No font uploaded. Body text uses the theme font.</p>
        ) : null}
      </Stack>
    </div>
  );
}
