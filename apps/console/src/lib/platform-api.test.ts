import { afterEach, describe, expect, it, vi } from "vitest";

import { platformBilling, platformSession } from "./platform-api.ts";

vi.mock("next/headers", () => ({
  headers: () => Promise.resolve(new Headers({ cookie: "session=x" })),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

const answer = (status: number, body: unknown) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json(body, { status }))),
  );
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("platform calls", () => {
  it("send an admin without a recent passkey sign-in to the passkey page, reads and writes alike", async () => {
    const to = "redirect /connect/platform/passkey?next=/platform";
    answer(401, { code: "PASSKEY_REQUIRED" });
    await expect(platformSession()).rejects.toThrow(to);
    await expect(platformBilling("/plans", { method: "POST", body: {} })).rejects.toThrow(to);
  });

  it("return every other answer to the caller", async () => {
    answer(401, { code: "UNAUTHENTICATED" });
    expect((await platformSession()).status).toBe(401);
    answer(404, { code: "NOT_FOUND" });
    expect((await platformSession()).status).toBe(404);
    answer(200, { items: [] });
    expect(await platformBilling("/plans")).toEqual({ status: 200, json: { items: [] } });
  });
});
