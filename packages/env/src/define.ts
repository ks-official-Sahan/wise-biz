import { z } from "zod";

import { EnvError } from "./error.ts";

export type EnvSource = Readonly<Record<string, string | undefined>>;

const MIN_SECRET = 32;

/** Drop unset and "" entries: .env files commonly leave keys empty. */
function clean(source: EnvSource): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined && v !== "") out[k] = v;
  }
  return out;
}

function kind(issue: z.core.$ZodIssue, present: boolean): string {
  if (!present && (issue.code === "invalid_type" || issue.code === "invalid_value")) {
    return "required";
  }
  switch (issue.code) {
    case "invalid_type":
      return present ? "invalid type" : "required";
    case "invalid_format":
      return `invalid ${issue.format}`;
    case "too_small":
      return "too short or small";
    case "too_big":
      return "too long or large";
    case "invalid_value":
      return "invalid value";
    case "custom":
      return issue.message; // only our own static messages are used with refine
    default:
      return "invalid";
  }
}

function freezeDeep<T extends object>(obj: T): Readonly<T> {
  for (const v of Object.values(obj)) {
    if (Array.isArray(v)) Object.freeze(v);
  }
  return Object.freeze(obj);
}

/** Validate env against a zod shape. Throws EnvError naming every bad key, never values. */
export function defineEnv<S extends z.ZodRawShape>(
  shape: S,
  source: EnvSource = process.env,
): Readonly<z.output<z.ZodObject<S>>> {
  const cleaned = clean(source);
  const result = z.object(shape).safeParse(cleaned);
  if (result.success) return freezeDeep(result.data);

  const problems = new Map<string, string>();
  for (const issue of result.error.issues) {
    const key = String(issue.path[0] ?? "env");
    if (!problems.has(key)) problems.set(key, kind(issue, key in cleaned));
  }
  throw new EnvError(problems);
}

/** Settings that only work as a set: all of them or none. Names the missing keys, never a value. */
export function assertTogether(
  env: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): void {
  const missing = keys.filter((key) => env[key] === undefined);
  if (missing.length === 0 || missing.length === keys.length) return;
  throw new EnvError(new Map(missing.map((key) => [key, "required when the other is set"])));
}

/** Values shipped in .env.example; production must never run with them. */
const DEV_PLACEHOLDER = /change-me|^dev-only|^wb-dev-/i;

/** The entitlement signing key published in .env.example: anyone can forge tokens with it. */
const DEV_ENTITLEMENT_KEY = "duvo4OFOcRU77OW5JlFJiTMmgfEiVpeTbTQn7z1ypzY";

/** Dev-default role passwords from the local docker setup (password == role name). */
const DEV_DB_PASSWORDS: Readonly<Record<string, string>> = {
  DATABASE_URL: "wb_app",
  DATABASE_MIGRATOR_URL: "wb_migrator",
  DATABASE_WORKER_URL: "wb_worker",
  DATABASE_CHAINER_URL: "wb_chainer",
  DATABASE_IDENTITY_URL: "wb_identity",
  DATABASE_MCP_IDENTITY_URL: "wb_mcp",
  DATABASE_PLATFORM_URL: "wb_platform",
  DATABASE_STORE_MCP_URL: "wb_store_mcp",
  DATABASE_PLATFORM_MCP_URL: "wb_platform_mcp",
};

function hasDevDbPassword(key: string, value: string): boolean {
  const dev = DEV_DB_PASSWORDS[key];
  if (dev === undefined) return false;
  try {
    return decodeURIComponent(new URL(value).password) === dev;
  } catch {
    return false; // unparseable: defineEnv reports the format error; never echo it
  }
}

/**
 * Production-only guardrails. Pure: the secret source is a parameter. `required` names the secrets the service must
 * have; pass only what it declares (a resource server holds no auth secret). Every check of a value still applies.
 */
export function assertProductionEnv(
  source: EnvSource = process.env,
  required: readonly string[] = ["AUTH_SECRET"],
): void {
  const env = clean(source);
  const { NODE_ENV, EMAIL_PROVIDER } = env;
  if (NODE_ENV === "development" || NODE_ENV === "test") return;

  const problems = new Map<string, string>();
  if (NODE_ENV !== "production") {
    // Never infer a safe environment from absence or a typo.
    throw new EnvError(
      new Map([["NODE_ENV", NODE_ENV === undefined ? "required" : "invalid value"]]),
    );
  }
  for (const key of required) {
    if (env[key] === undefined) problems.set(key, "required");
  }
  for (const [key, value] of Object.entries(env)) {
    // PIN_PEPPER keys every operator PIN hash: as sensitive as a secret, though its name does not say so.
    const isPepper = key === "PIN_PEPPER";
    if ((key.endsWith("_SECRET") || isPepper) && value.length < MIN_SECRET) {
      problems.set(key, `too short (min ${String(MIN_SECRET)})`);
    } else if (
      (/_SECRET|_KEY$|_KEK$|_PASSWORD$/.test(key) || isPepper) &&
      DEV_PLACEHOLDER.test(value)
    ) {
      problems.set(key, "dev placeholder from .env.example is not allowed in production");
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (hasDevDbPassword(key, value)) {
      problems.set(key, "dev database password is not allowed in production");
    }
  }
  if (env.ENTITLEMENT_SIGNING_KEY === DEV_ENTITLEMENT_KEY) {
    problems.set(
      "ENTITLEMENT_SIGNING_KEY",
      "dev key from .env.example is not allowed in production",
    );
  }
  if (env.PAYMENTS_SIMULATOR_SECRET !== undefined) {
    // ADR 0032: the sandbox gateway approves any payment on request; it must never run against real money.
    problems.set(
      "PAYMENTS_SIMULATOR_SECRET",
      "the payments simulator is not allowed in production",
    );
  }
  if (env.BILLING_GATEWAY_SECRET !== undefined) {
    // ADR 0039: only the simulator adapter exists for platform invoices today; it must never run against real money.
    problems.set(
      "BILLING_GATEWAY_SECRET",
      "the billing simulator gateway is not allowed in production",
    );
  }
  if (env.DEMO_PASSWORD !== undefined) {
    problems.set("DEMO_PASSWORD", "demo seed password is not allowed in production");
  }
  if (EMAIL_PROVIDER === "capture") {
    problems.set("EMAIL_PROVIDER", "capture is not allowed in production");
  }
  if (
    (env.CORS_ORIGINS ?? "")
      .split(",")
      .map((o) => o.trim())
      .includes("*")
  ) {
    problems.set(
      "CORS_ORIGINS",
      "wildcard origin is not allowed in production (credentials are on)",
    );
  }
  if (env.EVENT_BUS === "kafka") {
    // The broker link carries every tenant's events: encrypted and authenticated, never open.
    for (const key of [
      "KAFKA_BROKERS",
      "KAFKA_SASL_MECHANISM",
      "KAFKA_SASL_USERNAME",
      "KAFKA_SASL_PASSWORD",
    ]) {
      if ((env[key] ?? "") === "") problems.set(key, "required when EVENT_BUS=kafka");
    }
    if (!/^(true|1|yes|on|y)$/i.test(env.KAFKA_TLS ?? "")) {
      problems.set("KAFKA_TLS", "must be true when EVENT_BUS=kafka");
    }
  }
  if (problems.size > 0) throw new EnvError(problems);
}
