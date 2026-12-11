import { describe, expect, it } from "vitest";

import { collectRequest, MAX_COLLECT_BYTES, readCapped } from "./collect.ts";

const API = "http://api.internal:3001";
const BODY = '{"p":"/p/tea","r":"https://ref.example/"}';

function req(init: Record<string, string> = {}): Headers {
  return new Headers({
    host: "shop.example.com",
    origin: "https://shop.example.com",
    ...init,
  });
}

describe("collectRequest", () => {
  it("builds the API request for a same-origin view", () => {
    const plan = collectRequest(req({ "user-agent": "UA/1" }), BODY, API);
    expect(plan).toEqual({
      url: "http://api.internal:3001/v1/storefront/public/collect?host=shop.example.com",
      body: BODY,
      headers: {
        "content-type": "application/json",
        "x-storefront-host": "shop.example.com",
        "user-agent": "UA/1",
      },
    });
  });

  it("drops cross-origin, missing-origin and hostless requests", () => {
    expect(collectRequest(req({ origin: "https://evil.example" }), BODY, API)).toBeUndefined();
    expect(collectRequest(new Headers({ host: "shop.example.com" }), BODY, API)).toBeUndefined();
    expect(
      collectRequest(new Headers({ origin: "https://shop.example.com" }), BODY, API),
    ).toBeUndefined();
  });

  it("uses x-forwarded-host ahead of host, as the shopper routes do", () => {
    const plan = collectRequest(
      req({ "x-forwarded-host": "shop.example.com", host: "10.0.0.2" }),
      BODY,
      API,
    );
    expect(plan?.headers["x-storefront-host"]).toBe("shop.example.com");
  });

  it("drops a body over 1024 bytes, counting bytes not characters", () => {
    expect(MAX_COLLECT_BYTES).toBe(1024);
    expect(collectRequest(req(), "x".repeat(1024), API)).toBeDefined();
    expect(collectRequest(req(), "x".repeat(1025), API)).toBeUndefined();
    // 600 two-byte characters = 1200 bytes, over the cap though only 600 characters.
    expect(collectRequest(req(), "é".repeat(600), API)).toBeUndefined();
  });

  it("drops a declared content-length over the cap before the body is read", () => {
    expect(collectRequest(req({ "content-length": "2048" }), BODY, API)).toBeUndefined();
  });

  it("picks the client IP from x-real-ip, else the first x-forwarded-for entry", () => {
    const real = collectRequest(req({ "x-real-ip": "203.0.113.7" }), BODY, API);
    expect(real?.headers["x-storefront-client-ip"]).toBe("203.0.113.7");

    const chain = collectRequest(req({ "x-forwarded-for": " 198.51.100.4 , 10.0.0.1" }), BODY, API);
    expect(chain?.headers["x-storefront-client-ip"]).toBe("198.51.100.4");
  });

  it("omits the client IP when no header carries one", () => {
    const plan = collectRequest(req({ "x-forwarded-for": " , " }), BODY, API);
    expect(plan?.headers).not.toHaveProperty("x-storefront-client-ip");
  });

  it("passes cf-ipcountry, dnt and sec-gpc through only when present", () => {
    const plan = collectRequest(req({ "cf-ipcountry": "NZ", dnt: "1", "sec-gpc": "1" }), BODY, API);
    expect(plan?.headers).toMatchObject({ "cf-ipcountry": "NZ", dnt: "1", "sec-gpc": "1" });

    const bare = collectRequest(req(), BODY, API);
    expect(bare?.headers).not.toHaveProperty("cf-ipcountry");
    expect(bare?.headers).not.toHaveProperty("dnt");
    expect(bare?.headers).not.toHaveProperty("sec-gpc");
  });

  it("never forwards cookies or the shopper token", () => {
    const plan = collectRequest(
      req({
        cookie: "sf_session=secret",
        authorization: "Bearer x",
        "x-shopper-token": "secret",
      }),
      BODY,
      API,
    );
    const keys = Object.keys(plan?.headers ?? {});
    expect(keys).not.toContain("cookie");
    expect(keys).not.toContain("authorization");
    expect(keys).not.toContain("x-shopper-token");
    expect(JSON.stringify(plan)).not.toContain("secret");
  });

  it("drops when the API origin is unset", () => {
    expect(collectRequest(req(), BODY, undefined)).toBeUndefined();
  });
});

describe("readCapped", () => {
  function chunked(parts: string[]): Request {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(enc.encode(p));
        c.close();
      },
    });
    return new Request("http://x/api/collect", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
  }

  it("returns the body under the cap", async () => {
    await expect(readCapped(chunked(['{"p":', '"/a"}']))).resolves.toBe('{"p":"/a"}');
  });

  it("drops a chunked body past the cap without a content-length", async () => {
    await expect(readCapped(chunked(["a".repeat(600), "b".repeat(600)]))).resolves.toBeUndefined();
  });

  it("treats a missing body as empty", async () => {
    await expect(readCapped(new Request("http://x/api/collect", { method: "POST" }))).resolves.toBe(
      "",
    );
  });

  it("honours a custom cap at the exact boundary", async () => {
    await expect(readCapped(chunked(["abcd"]), 4)).resolves.toBe("abcd");
    await expect(readCapped(chunked(["abcde"]), 4)).resolves.toBeUndefined();
  });
});
