import { REDACT_PATHS, serializeErr } from "@wise-biz/observability";
import { pino } from "pino";

import type { DestinationStream, Logger } from "pino";

export function createLogger(level = "info", destination?: DestinationStream): Logger {
  const opts = {
    level,
    base: { service: "wise-biz-mcp-platform" },
    redact: { paths: [...REDACT_PATHS], censor: "[Redacted]" },
    serializers: { err: serializeErr },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  return destination ? pino(opts, destination) : pino(opts);
}
