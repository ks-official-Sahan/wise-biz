import { describe, expect, it } from "vitest";

import { signOutDevice } from "../src/runtime/sign-out.ts";

import type { StorageAdapter } from "@wise-biz/sync";

function harness(o: {
  outbox?: "safe" | "unsynced" | "sale-while-stopping" | "none";
  storage?: boolean;
  wipeFails?: boolean;
}) {
  const calls: string[] = [];
  let asserts = 0;
  const outbox =
    o.outbox === "none"
      ? undefined
      : {
          assertSafeToSignOut: () => {
            calls.push("assert");
            asserts += 1;
            return o.outbox === "unsynced" || (o.outbox === "sale-while-stopping" && asserts === 2)
              ? Promise.reject(new Error("unsynced commands"))
              : Promise.resolve();
          },
        };
  const storage =
    o.storage === false
      ? undefined
      : ({
          close: () => {
            calls.push("close");
            return Promise.resolve();
          },
        } as unknown as StorageAdapter);
  const run = () =>
    signOutDevice({
      outbox,
      storage,
      stop: () => {
        calls.push("stop");
        return Promise.resolve();
      },
      resume: () => {
        calls.push("resume");
        return Promise.resolve();
      },
      wipe: () => {
        calls.push("wipe");
        return o.wipeFails === true ? Promise.reject(new Error("disk")) : Promise.resolve();
      },
      clearVault: () => {
        calls.push("vault");
        return Promise.resolve();
      },
    });
  return { calls, run };
}

describe("sign-out", () => {
  it("checks the outbox, stops sync, closes and deletes the database, then forgets the identity", async () => {
    const h = harness({ outbox: "safe" });
    await h.run();
    expect(h.calls).toEqual(["assert", "stop", "assert", "close", "wipe", "vault"]);
  });

  it("unsynced commands stop sign-out before anything is closed or deleted", async () => {
    const h = harness({ outbox: "unsynced" });
    await expect(h.run()).rejects.toThrow("unsynced");
    expect(h.calls).toEqual(["assert"]);
  });

  it("a sale that lands while sync stops cancels sign-out and resumes sync", async () => {
    const h = harness({ outbox: "sale-while-stopping" });
    await expect(h.run()).rejects.toThrow("unsynced");
    expect(h.calls).toEqual(["assert", "stop", "assert", "resume"]);
  });

  it("keeps a database this run never checked (sync not started), closes it and still signs out", async () => {
    const h = harness({ outbox: "none" });
    await h.run();
    expect(h.calls).toEqual(["stop", "close", "vault"]);
  });

  it("a failed delete keeps the identity, so sign-out can be retried", async () => {
    const h = harness({ outbox: "safe", wipeFails: true });
    await expect(h.run()).rejects.toThrow("disk");
    expect(h.calls).not.toContain("vault");
  });
});
