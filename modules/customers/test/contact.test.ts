import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { customerEmail } from "../src/index.ts";

import { appFor, call, mk, setup, teardown, workerCrypto } from "./campaign-fixtures.ts";

import type { Env } from "./campaign-fixtures.ts";

let e: Env;
beforeAll(async () => {
  e = await setup();
});
afterAll(() => teardown(e));

describe("customerEmail", () => {
  it("returns the live address, follows a merge, and gives null when erased, missing or foreign", async () => {
    const T = uuidv7();
    const app = appFor(e.app, T);
    const lookup = (tenantId: string, id: string) =>
      customerEmail(e.worker, workerCrypto(e.worker), tenantId, id);

    const a = await mk(app, { displayName: "Contact A", email: "a@example.test" });
    expect(await lookup(T, a)).toBe("a@example.test");

    const src = await mk(app, { displayName: "Contact Src" });
    expect(await lookup(T, src)).toBeNull();
    expect((await call(app, "POST", `/${src}/merge`, { intoId: a })).status).toBe(200);
    expect(await lookup(T, src)).toBe("a@example.test");

    expect(await lookup(uuidv7(), a)).toBeNull();
    expect(await lookup(T, uuidv7())).toBeNull();

    expect((await call(app, "POST", `/${a}/erase`, {})).status).toBe(200);
    expect(await lookup(T, src)).toBeNull();
  });
});
