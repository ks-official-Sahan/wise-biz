import { DomainError } from "@wise-biz/errors";
import { describe, expect, it } from "vitest";

import { parseIfMatch, stale } from "./if-match.ts";

describe("parseIfMatch", () => {
  it.each([
    ["3", 3],
    ['"3"', 3],
    ['W/"12"', 12],
    [" 0 ", 0],
  ])("reads %j as %i", (h, v) => {
    expect(parseIfMatch(h)).toBe(v);
  });

  it.each([undefined, "", "*", "-1", "1.5", '"abc"', "1234567890"])("rejects %j as 422", (h) => {
    expect(() => parseIfMatch(h)).toThrow(expect.objectContaining({ code: "VALIDATION_FAILED" }));
  });

  it("stale is a 412", () => {
    expect(stale()).toBeInstanceOf(DomainError);
    expect(stale().code).toBe("PRECONDITION_FAILED");
  });
});
