import { describe, expect, it } from "vitest";

import { REDACT_PATHS as API_REDACT_PATHS } from "../../api/src/logger.ts";
import { createLogger, REDACT_PATHS } from "../src/logger.ts";

describe("store mcp logger", () => {
  it("redacts the same paths as the API logger", () => {
    expect(REDACT_PATHS).toEqual(API_REDACT_PATHS);
  });

  it("censors credentials and contact data, and drops pg row detail from errors", () => {
    let line = "";
    const logger = createLogger("info", { write: (s: string) => (line += s) });
    const err = Object.assign(new Error("duplicate key"), { detail: "Key (email)=(a@b.test)" });
    logger.error(
      { req: { headers: { authorization: "Bearer abc.def" } }, email: "a@b.test", err },
      "failed",
    );
    expect(line).not.toContain("abc.def");
    expect(line).not.toContain("a@b.test");
    expect(line).toContain("duplicate key");
  });
});
