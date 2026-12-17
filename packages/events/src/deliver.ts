import {
  ROOT_CONTEXT,
  context,
  SpanKind,
  SpanStatusCode,
  createTraceState,
  isSpanContextValid,
  trace,
} from "@opentelemetry/api";

import type { ConsumerDefinition } from "./consumer.ts";
import type { BusLogger, EventMessage, OnMetric } from "./message.ts";
import type { Context, Span } from "@opentelemetry/api";

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** Parent context from the event's W3C headers (set by the API at outbox write). Invalid or absent: a new root. */
function parentOf(headers: Readonly<Record<string, unknown>>): Context {
  const m = typeof headers.traceparent === "string" ? TRACEPARENT.exec(headers.traceparent) : null;
  if (!m) return ROOT_CONTEXT;
  const [traceId, spanId, flags] = m.slice(1) as [string, string, string]; // the regex guarantees three groups
  const ts = headers.tracestate;
  const sc = {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flags, 16),
    isRemote: true,
    ...(typeof ts === "string" && ts !== "" ? { traceState: createTraceState(ts) } : {}),
  };
  return isSpanContextValid(sc) ? trace.setSpanContext(ROOT_CONTEXT, sc) : ROOT_CONTEXT;
}

export type BackoffOptions = Readonly<{
  /** First retry delay (default 100 ms); doubles each retry. */
  baseMs?: number;
  /** Returns [0,1); default Math.random. Delay = exp * (0.5 + random()/2). */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}>;

export const MAX_ERROR_CHARS = 1000;
export const MAX_LOG_ERROR_CHARS = 200;

export const truncateError = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS);

/** Run a side-effect hook (log / metric) that must never change delivery. Swallows anything it throws. */
export function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    // observability must not affect delivery
  }
}

/** Loggable error summary: class, code, first line cut to 200 chars. Never payload, stack or pg detail. */
export function describeError(err: unknown): {
  errorClass: string;
  code?: string | number;
  error: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  const error = (raw.split("\n", 1)[0] ?? "").slice(0, MAX_LOG_ERROR_CHARS);
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return {
    errorClass: err instanceof Error ? err.constructor.name : typeof err,
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    error,
  };
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export type DeliverDeps = Readonly<{
  logger: BusLogger;
  onMetric?: OnMetric | undefined;
  backoff?: BackoffOptions | undefined;
}>;

/**
 * One consumer delivery as a CONSUMER span continuing the producer's trace. Also records consumer lag (now minus the
 * event's createdAt, at delivery start) and handle time. Attributes are ids and names only: no payload, no error text.
 */
export async function deliver(
  deps: DeliverDeps,
  consumer: ConsumerDefinition,
  event: EventMessage,
  attemptOnce: (attempt: number) => Promise<"done" | "duplicate">,
  deadLetter: (error: string, attempts: number) => Promise<void>,
): Promise<"ok" | "failed"> {
  const started = Date.now();
  const labels = { consumer: consumer.name };
  const parent = parentOf(event.headers);
  const span = trace.getTracer("wise-biz-events").startSpan(
    `consume ${event.type}`,
    {
      kind: SpanKind.CONSUMER,
      attributes: {
        "wb.consumer": consumer.name,
        "wb.event.type": event.type,
        "wb.event.id": event.id,
        "wb.tenant_id": event.tenantId,
      },
    },
    parent,
  );
  safe(() =>
    deps.onMetric?.("consumer_lag_ms", Math.max(0, started - event.createdAt.getTime()), labels),
  );
  try {
    // Active span for the handler: events it appends (appendOutbox) carry this span's traceparent.
    return await context.with(trace.setSpan(parent, span), () =>
      deliverLoop(deps, consumer, event, attemptOnce, deadLetter, span),
    );
  } finally {
    safe(() => deps.onMetric?.("handle_ms", Date.now() - started, labels));
    span.end();
  }
}

/**
 * Run `attemptOnce` up to consumer.maxAttempts with exponential backoff.
 * `attemptOnce` returns "done" | "duplicate" or throws. After the last failure `deadLetter` is called.
 * Returns "ok" (handled or parked) or "failed" (parking itself failed: the caller must not treat the
 * event as delivered). Logs and metrics are wrapped in `safe` and sit outside every try that decides
 * the outcome, so a throwing hook after a commit can never cause a retry or a dead letter.
 */
async function deliverLoop(
  deps: DeliverDeps,
  consumer: ConsumerDefinition,
  event: EventMessage,
  attemptOnce: (attempt: number) => Promise<"done" | "duplicate">,
  deadLetter: (error: string, attempts: number) => Promise<void>,
  span: Span,
): Promise<"ok" | "failed"> {
  const { logger, onMetric } = deps;
  const base = deps.backoff?.baseMs ?? 100;
  const random = deps.backoff?.random ?? Math.random;
  const sleep = deps.backoff?.sleep ?? defaultSleep;
  const labels = { consumer: consumer.name };
  const ids = { consumer: consumer.name, eventId: event.id, tenantId: event.tenantId };
  let lastError: unknown;
  for (let attempt = 1; attempt <= consumer.maxAttempts; attempt++) {
    let outcome: "done" | "duplicate";
    try {
      outcome = await attemptOnce(attempt);
    } catch (err) {
      lastError = err;
      safe(() => {
        logger.warn({ ...ids, attempt, ...describeError(err) }, "consumer attempt failed");
      });
      if (attempt < consumer.maxAttempts) {
        safe(() => onMetric?.("retry", 1, labels));
        await sleep(base * 2 ** (attempt - 1) * (0.5 + random() / 2));
      }
      continue;
    }
    safe(() => onMetric?.(outcome === "done" ? "processed" : "duplicate", 1, labels));
    return "ok";
  }
  const error = truncateError(lastError);
  try {
    await deadLetter(error, consumer.maxAttempts);
  } catch (err) {
    safe(() => {
      logger.error({ ...ids, ...describeError(err) }, "dead-letter parking failed");
    });
    safe(() => onMetric?.("dead_letter_failed", 1, labels));
    safe(() => span.setStatus({ code: SpanStatusCode.ERROR, message: "dead_letter_failed" }));
    return "failed";
  }
  safe(() => onMetric?.("dead_letter", 1, labels));
  safe(() => span.setStatus({ code: SpanStatusCode.ERROR, message: "dead_lettered" }));
  safe(() => {
    logger.error({ ...ids, ...describeError(lastError) }, "event dead-lettered");
  });
  return "ok";
}
