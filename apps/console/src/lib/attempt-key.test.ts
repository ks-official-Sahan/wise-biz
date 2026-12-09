import { describe, expect, it, vi } from "vitest";

import type * as React from "react";

// useAttemptKey only needs a ref; a plain object stands in so the hook runs without a renderer.
vi.mock("react", async (orig) => ({
  ...(await orig<typeof React>()),
  useRef: <T>(v: T) => ({ current: v }),
}));

const { useAttemptKey } = await import("./procurement.ts");

describe("useAttemptKey", () => {
  it("replays the key for a retried signature and rotates on a new one", () => {
    const keyFor = useAttemptKey();
    const a = keyFor("suspend");
    expect(keyFor("suspend")).toBe(a);
    expect(keyFor("activate")).not.toBe(a);
  });

  it("issues a new key for the same signature after done()", () => {
    const keyFor = useAttemptKey();
    const a = keyFor("restore|3");
    keyFor.done();
    expect(keyFor("restore|3")).not.toBe(a);
  });
});
