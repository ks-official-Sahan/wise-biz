import { describe, expect, it } from "vitest";

import { REDACT_PATHS, serializeErr } from "../src/index.ts";

describe("log redaction", () => {
  it("covers credentials and contact data at the common nestings", () => {
    for (const path of ["password", "*.*.token", "req.headers.authorization", "*.email"]) {
      expect(REDACT_PATHS).toContain(path);
    }
    expect(REDACT_PATHS).toContain('req.headers["set-cookie"]');
  });

  it("drops pg row detail from errors, keeping the code", () => {
    const err = Object.assign(new Error("duplicate key"), {
      code: "23505",
      detail: "Key (email)=(a@b.test)",
    });
    expect(serializeErr(err)).toMatchObject({ message: "duplicate key", code: "23505" });
    expect(serializeErr(err)).not.toHaveProperty("detail");
    expect(serializeErr(new Error("x"))).not.toHaveProperty("code");
    expect(serializeErr("plain")).toBe("plain");
  });
});
