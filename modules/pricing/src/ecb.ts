import { divRound } from "@wise-biz/money";

import type { FxPair, FxRateProvider } from "./jobs.ts";

/** The ECB's daily reference rates: about 30 currencies against EUR, published around 16:00 CET on working days. */
export const ECB_DAILY_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
const TIMEOUT_MS = 10_000;
/** The real document is about 2 KB; anything far larger is not it. */
const MAX_BYTES = 64 * 1024;
const PLACES = 10;
const SCALE = 10n ** BigInt(PLACES);

export interface EcbDay {
  /** YYYY-MM-DD, the ECB publication day. */
  readonly date: string;
  /** Currency code to decimal string: 1 EUR = rate currency. */
  readonly rates: ReadonlyMap<string, string>;
}

/** Reads eurofxref-daily.xml. Throws when the document has no date or no rates, so the job keeps the old ones. */
export function parseEcbDaily(xml: string): EcbDay {
  const date = /<Cube\s+time=["'](\d{4}-\d{2}-\d{2})["']/.exec(xml)?.[1];
  const rates = new Map<string, string>();
  const re = /<Cube\s+currency=["']([A-Z]{3})["']\s+rate=["'](\d{1,10}(?:\.\d{1,10})?)["']/g;
  for (const [, code, rate] of xml.matchAll(re)) {
    if (code !== undefined && rate !== undefined) rates.set(code, rate);
  }
  if (date === undefined || rates.size === 0)
    throw new Error("ecb: not a daily reference-rate document");
  return { date, rates };
}

const toScaled = (rate: string): bigint => {
  const [int = "0", frac = ""] = rate.split(".");
  return BigInt(int + frac.padEnd(PLACES, "0"));
};
const fromScaled = (v: bigint): string => {
  const s = v.toString().padStart(PLACES + 1, "0");
  const frac = s.slice(-PLACES).replace(/0+$/, "");
  return frac === "" ? s.slice(0, -PLACES) : `${s.slice(0, -PLACES)}.${frac}`;
};

/** 1 base = ? quote, from the EUR rates. EUR itself is 1. Undefined when ECB does not quote either side. */
function cross(rates: ReadonlyMap<string, string>, p: FxPair): string | undefined {
  const b = p.base === "EUR" ? "1" : rates.get(p.base);
  const q = p.quote === "EUR" ? "1" : rates.get(p.quote);
  if (b === undefined || q === undefined) return undefined;
  if (p.base === "EUR") return q;
  const v = divRound(toScaled(q) * SCALE, toScaled(b), "half-even");
  // A rate that rounds to zero at 10 places cannot be stored; leave that pair to a manual rate.
  return v === 0n ? undefined : fromScaled(v);
}

export interface EcbDeps {
  /** Injected for tests; defaults to the global fetch. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly url?: string;
}

/**
 * The FX provider for the free ECB feed. Answers every pair whose two sides ECB quotes, crossed through EUR with
 * exact integer arithmetic. ECB has no LKR, so LKR pairs stay manual (decision 2026-12-12).
 */
export function createEcbProvider(deps: EcbDeps = {}): FxRateProvider {
  const doFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  return {
    async rates(pairs) {
      const res = await doFetch(deps.url ?? ECB_DAILY_URL, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { accept: "application/xml, text/xml" },
      });
      if (!res.ok) throw new Error(`ecb: HTTP ${String(res.status)}`);
      const body = await res.text();
      if (body.length > MAX_BYTES) throw new Error("ecb: response too large");
      const day = parseEcbDaily(body);
      // Published at 16:00 CET (15:00 UTC) or 16:00 CEST (14:00 UTC): 14:00 UTC is never after the real release.
      const asOf = new Date(`${day.date}T14:00:00.000Z`);
      const out: (FxPair & { rate: string; asOf: Date })[] = [];
      for (const p of pairs) {
        const rate = cross(day.rates, p);
        if (rate !== undefined) out.push({ base: p.base, quote: p.quote, rate, asOf });
      }
      return out;
    },
  };
}
