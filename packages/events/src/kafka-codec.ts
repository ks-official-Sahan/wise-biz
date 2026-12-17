import type { EventMessage } from "./message.ts";

/** Errors that mean the record itself is bad; everything else is the broker or the network and is transient. */
const PERMANENT =
  /UNKNOWN_TOPIC|unknown topic|MSG_SIZE_TOO_LARGE|message size too large|INVALID_MSG|invalid message/i;

/** True unless the produce error says the record itself is bad (a missing `code` is just ignored). */
export const isTransientProduceError = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  const message = (err as { message?: unknown } | null)?.message;
  return !PERMANENT.test(
    `${typeof code === "string" || typeof code === "number" ? String(code) : ""} ${typeof message === "string" ? message : ""}`,
  );
};

export const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      reject(new Error(`${what} timed out after ${String(ms)} ms`));
    }, ms);
    p.then(resolve, reject).finally(() => {
      clearTimeout(t);
    });
  });

/** Wire format (record value). Headers ride inside so non-string values survive the round trip. */
type Envelope = Readonly<{
  id: string;
  tenantId: string;
  type: string;
  version: number;
  payload: unknown;
  headers: Readonly<Record<string, unknown>>;
  createdAt: string;
}>;

export const encode = (e: EventMessage): string =>
  JSON.stringify({
    id: e.id,
    tenantId: e.tenantId,
    type: e.type,
    version: e.version,
    payload: e.payload,
    headers: e.headers,
    createdAt: e.createdAt.toISOString(),
  } satisfies Envelope);

/** Record headers for non-wb consumers (traceparent etc.): strings as-is, other values as JSON. */
export const recordHeaders = (h: Readonly<Record<string, unknown>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(h)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
  );

export function decode(topic: string, key: Buffer | null, value: Buffer | null): EventMessage {
  if (!value) throw new Error("empty record value");
  const o = JSON.parse(value.toString("utf8")) as Partial<Envelope>;
  if (
    typeof o.id !== "string" ||
    typeof o.tenantId !== "string" ||
    typeof o.type !== "string" ||
    typeof o.version !== "number" ||
    typeof o.createdAt !== "string"
  )
    throw new Error("malformed event envelope");
  return {
    id: o.id,
    tenantId: o.tenantId,
    topic,
    key: key?.toString("utf8") ?? o.tenantId,
    type: o.type,
    version: o.version,
    payload: o.payload,
    headers: o.headers ?? {},
    createdAt: new Date(o.createdAt),
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
