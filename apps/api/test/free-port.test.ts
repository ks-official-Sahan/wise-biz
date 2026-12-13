import { describe, expect, it } from "vitest";

import { onFreePort } from "./helpers.ts";

const inUse = (): Error => Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });

describe("onFreePort", () => {
  it("tries a new port when the first one was taken in between", async () => {
    const ports: string[] = [];
    const got = await onFreePort((port) => {
      ports.push(port);
      return ports.length === 1 ? Promise.reject(inUse()) : Promise.resolve(port);
    });
    expect(ports).toHaveLength(2);
    expect(got).toBe(ports[1]);
  });

  it("rethrows any other error at once", async () => {
    let calls = 0;
    await expect(
      onFreePort(() => {
        calls++;
        return Promise.reject(new Error("bad env"));
      }),
    ).rejects.toThrow("bad env");
    expect(calls).toBe(1);
  });

  it("gives up after the last try", async () => {
    let calls = 0;
    await expect(
      onFreePort(() => {
        calls++;
        return Promise.reject(inUse());
      }, 2),
    ).rejects.toThrow("EADDRINUSE");
    expect(calls).toBe(2);
  });
});
