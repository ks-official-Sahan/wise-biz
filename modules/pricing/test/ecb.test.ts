import { describe, expect, it } from "vitest";

import { createEcbProvider, parseEcbDaily } from "../src/ecb.ts";

// Trimmed from the real eurofxref-daily.xml: single-quoted attributes, EUR base.
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <gesmes:subject>Reference rates</gesmes:subject>
  <Cube>
    <Cube time='2026-12-11'>
      <Cube currency='USD' rate='1.0812'/>
      <Cube currency='JPY' rate='162.35'/>
      <Cube currency='GBP' rate='0.8325'/>
      <Cube currency='INR' rate='90.4515'/>
    </Cube>
  </Cube>
</gesmes:Envelope>`;

describe("parseEcbDaily", () => {
  it("reads the date and the EUR rates", () => {
    const day = parseEcbDaily(XML);
    expect(day.date).toBe("2026-12-11");
    expect(day.rates.get("USD")).toBe("1.0812");
    expect(day.rates.get("INR")).toBe("90.4515");
  });

  it("rejects a document without a date or rates", () => {
    expect(() => parseEcbDaily("<html>maintenance</html>")).toThrow();
  });
});

describe("createEcbProvider", () => {
  const provider = createEcbProvider({ fetch: () => Promise.resolve(new Response(XML)) });

  it("answers EUR pairs, inverse pairs and cross pairs; never pairs ECB does not quote", async () => {
    const out = await provider.rates([
      { base: "EUR", quote: "USD" },
      { base: "USD", quote: "EUR" },
      { base: "USD", quote: "JPY" },
      { base: "GBP", quote: "INR" },
      { base: "USD", quote: "LKR" },
      { base: "LKR", quote: "EUR" },
    ]);
    const byPair = Object.fromEntries(out.map((r) => [`${r.base}/${r.quote}`, r.rate]));
    // Worked by hand: 1/1.0812, 162.35/1.0812 and 90.4515/0.8325, half-even to 10 places.
    expect(byPair).toEqual({
      "EUR/USD": "1.0812",
      "USD/EUR": "0.9248982612",
      "USD/JPY": "150.1572327044",
      "GBP/INR": "108.6504504505",
    });
  });

  it("dates every rate at the ECB publication day, before the 16:00 CET release", async () => {
    const [r] = await provider.rates([{ base: "EUR", quote: "USD" }]);
    expect(r?.asOf.toISOString()).toBe("2026-12-11T14:00:00.000Z");
  });

  it("fails on a non-2xx answer so the job logs it and keeps the old rates", async () => {
    const down = createEcbProvider({
      fetch: () => Promise.resolve(new Response("busy", { status: 503 })),
    });
    await expect(down.rates([{ base: "EUR", quote: "USD" }])).rejects.toThrow(/503/);
  });
});
