"use client";

import { useMemo } from "react";

import { CARD_BLOCKS, code128Modules } from "@/lib/cards.ts";
import { barRuns } from "@/lib/labels.ts";
import { qrMatrix, qrPath } from "@/lib/qr.ts";

import s from "./card-face.module.css";
import { styleRef } from "./ui.tsx";

import type { CardBlock, CardCodeKind } from "@/lib/cards.ts";

export interface CardData {
  readonly business: string;
  readonly name: string;
  readonly number: string;
  readonly tier: string | null;
  /** What the code encodes: cardCode(customerId). */
  readonly code: string;
}

/** Code128 asks for at least ten blank modules either side. */
const BAR_QUIET = 10;

function Code({ kind, text }: { readonly kind: CardCodeKind; readonly text: string }) {
  const art = useMemo(() => {
    if (kind === "qr") return { kind, ...qrPath(qrMatrix(text)) };
    const modules = code128Modules(text);
    return modules === null ? null : { kind, modules };
  }, [kind, text]);
  if (art === null) return null;
  if (art.kind === "qr")
    return (
      <div className={s.code}>
        <svg
          className={s.qr}
          role="img"
          aria-label="Card QR code"
          viewBox={`0 0 ${String(art.viewBox)} ${String(art.viewBox)}`}
          shapeRendering="crispEdges"
        >
          <path d={art.d} fill="#000" />
        </svg>
      </div>
    );
  const width = art.modules.length + BAR_QUIET * 2;
  return (
    <div className={s.code}>
      <svg
        className={s.bars}
        role="img"
        aria-label="Card barcode"
        viewBox={`0 0 ${String(width)} 40`}
        preserveAspectRatio="none"
        shapeRendering="crispEdges"
      >
        {barRuns(art.modules).map((r) => (
          <rect key={r.x} x={r.x + BAR_QUIET} y={0} width={r.w} height={40} fill="#000" />
        ))}
      </svg>
    </div>
  );
}

function Block({
  block,
  kind,
  data,
}: {
  readonly block: CardBlock;
  readonly kind: CardCodeKind;
  readonly data: CardData;
}) {
  const align = s[block.align ?? "left"];
  switch (block.type) {
    case "code":
      return <Code kind={kind} text={data.code} />;
    case "logo":
      return <div className={`${s.logo ?? ""} ${align ?? ""}`}>{data.business}</div>;
    case "business":
      return <div className={align}>{data.business}</div>;
    case "name":
      return <div className={`${s.name ?? ""} ${align ?? ""}`}>{data.name}</div>;
    case "number":
      return <div className={`${s.number ?? ""} ${align ?? ""}`}>{data.number}</div>;
    case "tier":
      return data.tier === null ? null : (
        <div className={`${s.tier ?? ""} ${align ?? ""}`}>{data.tier}</div>
      );
    case "text":
      return <div className={align}>{block.text ?? ""}</div>;
  }
}

/** One side of a CR80 loyalty card, at true size. Prints one card per page on the cr80 named page. */
export function CardFace({
  side,
  blocks,
  kind,
  data,
  vars,
}: {
  readonly side: "front" | "back";
  readonly blocks: readonly CardBlock[];
  readonly kind: CardCodeKind;
  readonly data: CardData;
  readonly vars: Record<string, string>;
}) {
  return (
    <section
      className={`${s.card ?? ""} ${side === "front" ? (s.front ?? "") : ""}`}
      ref={styleRef(vars)}
      aria-label={`Card ${side}`}
    >
      {blocks.map((b, i) => (
        <Block key={`${b.type}-${String(i)}`} block={b} kind={kind} data={data} />
      ))}
    </section>
  );
}

export const cardBlockLabel = (type: CardBlock["type"]): string =>
  CARD_BLOCKS.find((b) => b.type === type)?.label ?? type;
