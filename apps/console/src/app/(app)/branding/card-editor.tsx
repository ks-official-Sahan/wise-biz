"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { CardFace, cardBlockLabel } from "@/components/card-face.tsx";
import {
  Alert,
  Button,
  ErrorState,
  Row,
  SelectField,
  SkeletonRows,
  Stack,
  TextField,
} from "@/components/ui.tsx";
import { ApiError, api } from "@/lib/api.ts";
import { moveBlock, useThemeState } from "@/lib/branding.ts";
import {
  CARD_BLOCKS,
  DEFAULT_CARD,
  MAX_CARD_TEXT,
  MAX_SIDE_BLOCKS,
  cardKeys,
  cardProblems,
  cardVars,
  useCardTemplate,
} from "@/lib/cards.ts";
import { useCommand } from "@/lib/command.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./branding.module.css";

import type { CardBlock, CardBlockType, CardCodeKind, CardTemplate } from "@/lib/cards.ts";

/** Icon buttons keep a 44 px touch target. */
const TARGET = { minWidth: 44, minHeight: 44 } as const;

type Side = "front" | "back";

export function CardEditor() {
  const { tenant } = useTenant();
  const template = useCardTemplate(tenant.tenantId);
  // Kept here: the editor remounts on every new version, and the message must survive that.
  const [notice, setNotice] = useState<string | null>(null);
  if (template.isPending) return <SkeletonRows label="Loading card" />;
  if (template.isError)
    return (
      <ErrorState
        error={template.error}
        onRetry={() => {
          void template.refetch();
        }}
      />
    );
  const stored = template.data;
  return (
    <Editor
      key={`${stored?.id ?? "new"}:${String(stored?.version ?? 0)}`}
      stored={stored}
      notice={notice}
      onNotice={setNotice}
    />
  );
}

function Editor({
  stored,
  notice,
  onNotice,
}: {
  stored: CardTemplate | null;
  notice: string | null;
  onNotice: (message: string | null) => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const theme = useThemeState(t);
  const [code, setCode] = useState<CardCodeKind>(stored?.code ?? DEFAULT_CARD.code);
  const [front, setFront] = useState<readonly CardBlock[]>(stored?.front ?? DEFAULT_CARD.front);
  const [back, setBack] = useState<readonly CardBlock[]>(stored?.back ?? DEFAULT_CARD.back);

  const design = { code, front, back };
  const problems = cardProblems(design);
  const vars = cardVars(theme.data);
  const sample = {
    business: tenant.name,
    name: "Amaya Perera",
    number: "7000 8000 0001",
    tier: "Gold",
    code: "WBC1:0190a8f0-0000-7000-8000-000000000001",
  };

  const save = useCommand(
    async (body: typeof design & { version?: number }, key: string) => {
      try {
        await api("PUT", "/v1/theming/card-template", { body, idempotencyKey: key });
      } catch (e) {
        // A stale version: load what is stored now, so the next save starts from it.
        if (e instanceof ApiError && e.status === 409)
          await qc.invalidateQueries({ queryKey: cardKeys.template(t) });
        throw e;
      }
      onNotice("Saved. New cards print with this layout.");
      await qc.invalidateQueries({ queryKey: cardKeys.template(t) });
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
        <SelectField
          label="Scannable code"
          value={code}
          help="QR scans more reliably from a phone camera and on small cards."
          options={[
            { value: "qr", label: "QR code" },
            { value: "code128", label: "Barcode (Code 128)" },
          ]}
          onChange={(e) => {
            edit(() => {
              setCode(e.target.value as CardCodeKind);
            });
          }}
        />
        <SideList
          side="front"
          blocks={front}
          onChange={(fn) => {
            edit(() => {
              setFront(fn);
            });
          }}
        />
        <SideList
          side="back"
          blocks={back}
          onChange={(fn) => {
            edit(() => {
              setBack(fn);
            });
          }}
        />

        {problems.length === 0 ? null : (
          <Alert tone="danger">
            <ul className={s.list}>
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </Alert>
        )}
        <div className={s.stickybar}>
          <Row spread>
            <span />
            <Button
              busy={save.busy}
              disabled={problems.length > 0}
              onClick={() =>
                void save.submit({
                  ...(stored === null ? {} : { version: stored.version }),
                  ...design,
                })
              }
            >
              Save card
            </Button>
          </Row>
        </div>
      </Stack>

      <Stack>
        <h2>Preview</h2>
        <CardFace side="front" blocks={front} kind={code} data={sample} vars={vars} />
        <CardFace side="back" blocks={back} kind={code} data={sample} vars={vars} />
        <p>
          True size (85.6 × 54 mm), sample customer, published theme colours. Print a real card from
          a customer’s page.
        </p>
      </Stack>
    </div>
  );
}

function SideList({
  side,
  blocks,
  onChange,
}: {
  side: Side;
  blocks: readonly CardBlock[];
  onChange: (fn: (cur: readonly CardBlock[]) => readonly CardBlock[]) => void;
}) {
  const [add, setAdd] = useState<CardBlockType>("text");
  const title = side === "front" ? "Front" : "Back";
  return (
    <Stack>
      <h2>{title}</h2>
      <ol className={s.list} aria-label={`${title} blocks, top to bottom`}>
        {blocks.map((b, i) => {
          const label = cardBlockLabel(b.type);
          return (
            <li
              key={`${b.type}-${String(i)}`}
              style={{ listStyle: "none", marginLeft: "-1.25rem" }}
            >
              <div className={s.blockRow}>
                <div>
                  <strong>{label}</strong>
                  {b.type === "code" ? null : (
                    <SelectField
                      label="Align"
                      value={b.align ?? "left"}
                      options={[
                        { value: "left", label: "Left" },
                        { value: "center", label: "Centre" },
                        { value: "right", label: "Right" },
                      ]}
                      onChange={(e) => {
                        const align = e.target.value as "left" | "center" | "right";
                        onChange((cur) => cur.map((x, j) => (j === i ? { ...x, align } : x)));
                      }}
                    />
                  )}
                  {b.type === "text" ? (
                    <TextField
                      label="Text"
                      value={b.text ?? ""}
                      maxLength={MAX_CARD_TEXT}
                      onChange={(e) => {
                        const text = e.target.value;
                        onChange((cur) => cur.map((x, j) => (j === i ? { ...x, text } : x)));
                      }}
                    />
                  ) : null}
                </div>
                <Row>
                  <Button
                    variant="ghost"
                    style={TARGET}
                    disabled={i === 0}
                    aria-label={`Move ${label} up on the ${side}`}
                    onClick={() => {
                      onChange((cur) => moveBlock(cur, i, -1));
                    }}
                  >
                    ↑
                  </Button>
                  <Button
                    variant="ghost"
                    style={TARGET}
                    disabled={i === blocks.length - 1}
                    aria-label={`Move ${label} down on the ${side}`}
                    onClick={() => {
                      onChange((cur) => moveBlock(cur, i, 1));
                    }}
                  >
                    ↓
                  </Button>
                  <Button
                    variant="ghost"
                    style={TARGET}
                    aria-label={`Remove ${label} from the ${side}`}
                    onClick={() => {
                      onChange((cur) => cur.filter((_, j) => j !== i));
                    }}
                  >
                    ✕
                  </Button>
                </Row>
              </div>
            </li>
          );
        })}
      </ol>
      <Row>
        <SelectField
          label={`Add to the ${side}`}
          value={add}
          options={CARD_BLOCKS.map((b) => ({ value: b.type, label: b.label }))}
          onChange={(e) => {
            setAdd(e.target.value as CardBlockType);
          }}
        />
        <Button
          variant="secondary"
          disabled={blocks.length >= MAX_SIDE_BLOCKS}
          onClick={() => {
            onChange((cur) => [...cur, { type: add, ...(add === "text" ? { text: "" } : {}) }]);
          }}
        >
          Add
        </Button>
      </Row>
    </Stack>
  );
}
