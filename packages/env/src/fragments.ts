import { z } from "zod";

const hasProtocol = (protocols: readonly string[]) => (value: string) =>
  protocols.some((p) => value.startsWith(p));

const pgUrl = z
  .url()
  .refine(hasProtocol(["postgres://", "postgresql://"]), { error: "invalid postgres url" });
const redisUrl = z
  .url()
  .refine(hasProtocol(["redis://", "rediss://"]), { error: "invalid redis url" });

export const databaseEnv = {
  DATABASE_URL: pgUrl,
  DATABASE_MIGRATOR_URL: pgUrl.optional(),
  /** Read-only replica (Neon read replica endpoint) for heavy reads that tolerate a little lag (reports). Optional. */
  DATABASE_READ_URL: pgUrl.optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(200).default(10),
};

export const redisEnv = {
  REDIS_URL: redisUrl,
};

/** Which `EventBus` adapter the workers run: in-process, Postgres (default), or Kafka. */
export const eventBusEnv = {
  EVENT_BUS: z.enum(["memory", "pg", "kafka"]).default("pg"),
};

/** TLS and SASL for the Kafka client. Required outside local development when EVENT_BUS=kafka (assertProductionEnv). */
export const kafkaClientEnv = {
  KAFKA_TLS: z.stringbool().optional(),
  KAFKA_SASL_MECHANISM: z.enum(["plain", "scram-sha-256", "scram-sha-512"]).optional(),
  KAFKA_SASL_USERNAME: z.string().min(1).optional(),
  KAFKA_SASL_PASSWORD: z.string().min(1).optional(),
};

export const kafkaEnv = {
  ...kafkaClientEnv,
  KAFKA_BROKERS: z
    .string()
    .transform((v) =>
      v
        .split(",")
        .map((b) => b.trim())
        .filter((b) => b.length > 0),
    )
    .pipe(z.array(z.string()).min(1)),
};

export const authEnv = {
  AUTH_SECRET: z.string().min(32),
  AUTH_URL: z.url(),
};

/** Store MCP: keys the HMAC of tool arguments in the audit log, so a phone or email cannot be guessed from it. */
export const mcpAuditEnv = {
  MCP_AUDIT_HASH_KEY: z.string().min(32),
};

export const storageEnv = {
  STORAGE_ENDPOINT: z.url().optional(),
  STORAGE_REGION: z.string().min(1).default("us-east-1"),
  STORAGE_BUCKET: z.string().min(1),
  STORAGE_ACCESS_KEY_ID: z.string().min(1),
  STORAGE_SECRET_ACCESS_KEY: z.string().min(1),
  STORAGE_FORCE_PATH_STYLE: z.stringbool().default(false),
  // Cloudflare R2 free-tier caps (ADR 0023). They apply only when STORAGE_ENDPOINT is an R2 endpoint.
  R2_LIMIT_STORAGE_BYTES: z.coerce.number().int().positive().default(9_500_000_000),
  R2_LIMIT_CLASS_A: z.coerce.number().int().positive().default(900_000),
  R2_LIMIT_CLASS_B: z.coerce.number().int().positive().default(9_500_000),
  /** Day of the month your Cloudflare billing period starts (1 to 28). */
  R2_PERIOD_ANCHOR_DAY: z.coerce.number().int().min(1).max(28).default(1),
  /** API token with Account Analytics: Read; lets the cap see all usage, not only this process. */
  CLOUDFLARE_ANALYTICS_TOKEN: z.string().min(1).optional(),
  /** Cloudflare account id (32 hex characters). The r2-usage script reads it; otherwise it is taken from STORAGE_ENDPOINT. */
  CLOUDFLARE_ACCOUNT_ID: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
};

const resendApiKey = z.string().min(1).optional();

/** Comma-separated addresses to a validated list. An empty or missing value is an empty list; a bad address stops the start. */
const addressList = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter((x) => x !== ""),
  )
  .pipe(z.array(z.email()).max(10));

/**
 * Transactional mail (@wise-biz/mailer), four providers: a local SMTP relay (MAIL_SMTP_HOST, Mailpit in development),
 * the Brevo API, Resend, and Brevo SMTP. EMAIL_PROVIDER names one; `auto` tries every configured one in this order
 * (EMAIL_PROVIDER_ORDER can move some first) and moves to the next when one fails for an account reason.
 */
export const mailEnv = {
  EMAIL_PROVIDER: z
    .enum(["auto", "smtp", "brevo-api", "resend", "brevo-smtp", "capture"])
    .default("auto"),
  EMAIL_PROVIDER_ORDER: z
    .string()
    .optional()
    .transform((v) =>
      (v ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter((x) => x !== ""),
    )
    .pipe(z.array(z.enum(["smtp", "brevo-api", "resend", "brevo-smtp"]))),
  MAIL_FROM: z.email(),
  /** Copies of every mail. See MAIL_COPY_MODE for what a copy contains. */
  MAIL_CC_EMAILS: addressList,
  MAIL_BCC_EMAILS: addressList,
  /** `redacted` (default): copies go in a separate mail with links and codes removed. `full`: real CC and BCC on the mail itself. */
  MAIL_COPY_MODE: z.enum(["redacted", "full"]).default("redacted"),
  MAIL_SMTP_HOST: z.string().min(1).optional(),
  MAIL_SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  RESEND_API_KEY: resendApiKey,
  /** Sender for Resend (a verified domain). Defaults to MAIL_FROM. */
  RESEND_EMAIL_SENDER_EMAIL: z.email().optional(),
  BREVO_API_KEY: z.string().min(1).optional(),
  /** Sender for Brevo, API and SMTP (a verified sender). Defaults to MAIL_FROM. */
  BREVO_EMAIL_SENDER_USER: z.email().optional(),
  BREVO_EMAIL_HOST: z.string().min(1).optional(),
  BREVO_EMAIL_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  BREVO_EMAIL_USE_TLS: z.stringbool().default(true),
  BREVO_EMAIL_HOST_USER: z.string().min(1).optional(),
  BREVO_EMAIL_HOST_PASSWORD: z.string().min(1).optional(),
  /** Free-tier daily sends: the provider is skipped past this (0 = no limit). Counted per process. */
  BREVO_DAILY_LIMIT: z.coerce.number().int().min(0).default(300),
  RESEND_DAILY_LIMIT: z.coerce.number().int().min(0).default(100),
};

/** HMAC key for invite tokens (tenancy). Never log it. */
export const inviteEnv = {
  INVITE_SECRET: z.string().min(32),
};

/** Pepper for operator PINs (devices): the Argon2 secret and the uniqueness HMAC key. Never log it; rotating it
 * invalidates every PIN. */
export const pinEnv = {
  PIN_PEPPER: z.string().min(32),
};

/**
 * Master key for customer PII (customers): wraps each tenant's data and lookup keys (envelope encryption, P2-05a).
 * 32 random bytes as base64url (43 characters). Never log it. Losing it makes every stored phone, email, note and
 * address unreadable; rotating it needs a re-wrap of the tenant keys (KMS can replace it behind the same port).
 */
export const customerEnv = {
  CUSTOMER_KEK: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "32 bytes as base64url (43 characters)"),
};

/**
 * Entitlement token signing (ADR 0040), API only. The private key is a 32-byte Ed25519 seed as base64url (43 characters);
 * never log it, never reuse it. Unset: the API serves no token (refused in production). `ENTITLEMENT_EXTRA_PUBLIC_KEYS`
 * lists `kid:publicKey` pairs (comma separated) that devices also trust: the previous key during a rotation, or the
 * next one before the server starts signing with it.
 */
export const entitlementEnv = {
  ENTITLEMENT_SIGNING_KEY: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/, "32 bytes as base64url (43 characters)")
    .optional(),
  ENTITLEMENT_KEY_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,32}$/)
    .default("k1"),
  ENTITLEMENT_EXTRA_PUBLIC_KEYS: z
    .string()
    .regex(/^([A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{43})(,[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{43})*$/)
    .optional(),
};

/** Public console base URL; email links (verify, invite) point here. */
export const consoleEnv = {
  CONSOLE_URL: z.url(),
};

/** Store MCP (ADR 0049). STORE_MCP_URL set = the API is its OAuth server; apps/mcp-store requires it. */
export const storeMcpEnv = {
  STORE_MCP_URL: z.url().optional(),
  // Where apps/mcp-store fetches the JWKS inside the network (default AUTH_URL); issuer checks use AUTH_URL.
  AUTH_INTERNAL_URL: z.url().optional(),
  STORE_MCP_PORT: z.coerce.number().int().min(1).max(65535).default(3003),
  // Where the console proxies /mcp; unset in production = 404.
  MCP_ORIGIN: z.url().optional(),
};

/** The platform MCP server's public URL (ADR 0055): the audience of platform-staff access tokens. */
export const platformMcpEnv = {
  PLATFORM_MCP_URL: z.url().optional(),
  PLATFORM_MCP_PORT: z.coerce.number().int().min(1).max(65535).default(3004),
};

/**
 * Cloudflare Access in front of apps/mcp-platform (ADR 0053). Both are required in production and set together
 * elsewhere (main.ts checks that); unset = no check, which only development and tests allow.
 */
export const cloudflareAccessEnv = {
  CF_ACCESS_TEAM_DOMAIN: z
    .string()
    .regex(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/, "https://<team>.cloudflareaccess.com")
    .optional(),
  CF_ACCESS_AUD: z.string().min(1).optional(),
};

/** WebAuthn relying-party id: a bare hostname, no scheme or port. */
export const webauthnEnv = {
  AUTH_RP_ID: z
    .string()
    .min(1)
    .max(253)
    .regex(
      /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/,
      { error: "invalid hostname" },
    )
    .default("localhost"),
};

/**
 * Payments sandbox gateway (ADR 0032): set it to mount the simulator and sign its webhooks. Unset = no gateway.
 * Refused in production. Never log it.
 */
export const paymentsEnv = {
  PAYMENTS_SIMULATOR_SECRET: z.string().min(32).optional(),
  /**
   * Public base URL of the API that hosts the simulator, e.g. http://localhost:3001. The API builds hosted-page links
   * from it; workers call the simulator through it (its state lives in the API process). Both need it with the secret.
   */
  PAYMENTS_SIMULATOR_API_URL: z.url().optional(),
  /** Public origin that serves `/p/:code` (the API's public URL). Unset: staff cannot create pay links. */
  PAYMENT_LINK_BASE_URL: z.url().optional(),
  /**
   * wise-biz's OWN merchant credentials for platform invoice pay links (ADR 0039), not a tenant's. Signs and verifies
   * the billing webhook. Unset = no pay link (bank transfer only). Never log it.
   */
  BILLING_GATEWAY_SECRET: z.string().min(32).optional(),
  /** Public base URL of the billing gateway (the simulator's, in dev). Needed with the secret. */
  BILLING_GATEWAY_API_URL: z.url().optional(),
};

/** Dev seed password (scripts/seed-demo.ts). Refused in production. */
export const demoSeedEnv = {
  DEMO_PASSWORD: z.string().min(12).optional(),
};

export const observabilityEnv = {
  NODE_ENV: z.enum(["development", "test", "production"]),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  SENTRY_DSN: z.url().optional(),
  /** Names the deployment in Sentry (staging, production); NODE_ENV is production in both. */
  SENTRY_ENVIRONMENT: z.string().min(1).optional(),
  SENTRY_RELEASE: z.string().min(1).optional(),
};

export const httpEnv = {
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((o) => o.trim())
        .filter((o) => o.length > 0),
    ),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
};

export const workerEnv = {
  DATABASE_WORKER_URL: pgUrl,
  WORKER_RELAY_BATCH: z.coerce.number().int().min(1).max(5000).default(500),
  WORKER_IDLE_MS: z.coerce.number().int().min(10).max(60_000).default(250),
  WORKER_LEASE_MS: z.coerce.number().int().min(1000).max(3_600_000).default(300_000),
  WORKER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(1000).default(10),
  WORKER_HANDLER_TIMEOUT_MS: z.coerce.number().int().min(100).max(600_000).default(30_000),
  /** inventory.batch.expiring fires when a batch with stock expires within this many days. */
  INVENTORY_EXPIRY_HORIZON_DAYS: z.coerce.number().int().min(0).max(365).default(7),
  /** devices.heartbeat.missed fires when an active terminal has been silent this many minutes. */
  DEVICE_SILENT_MINUTES: z.coerce.number().int().min(2).max(1440).default(10),
  /** FX rate source for the hourly pricing-fx-refresh job: `ecb` (free ECB daily rates; LKR stays manual) or `off`. */
  FX_PROVIDER: z.enum(["ecb", "off"]).default("off"),
};

/**
 * Realtime hints (apps/realtime). The ticket secret is shared by the API (mints) and the realtime service (verifies);
 * both are optional so a deployment without realtime still boots (terminals then rely on their poll). Never log it.
 */
export const realtimeEnv = {
  REALTIME_TICKET_SECRET: z.string().min(32).optional(),
  /** Public base URL terminals use to open the stream. */
  REALTIME_URL: z.url().optional(),
  /** 0 binds an ephemeral port (tests). */
  REALTIME_PORT: z.coerce.number().int().min(0).max(65535).default(3002),
  /** Open streams per instance; the next connection gets 503 so a load balancer can spread. */
  REALTIME_MAX_CONNECTIONS: z.coerce.number().int().min(1).max(1_000_000).default(20_000),
};

/** Online store (P2-07). All optional: unset keeps the dev defaults and skips the CDN purge. */
export const storefrontEnv = {
  /** Base domain for tenant subdomains, e.g. shop.example.com (default shop.localhost). */
  STOREFRONT_BASE_DOMAIN: z.string().min(1).optional(),
  /** Public base URL product images are served from (bucket behind the CDN), no trailing slash. */
  STOREFRONT_MEDIA_BASE_URL: z.url().optional(),
  /** Cloudflare zone and API token (Cache Purge permission) for purge-by-tag; both empty = no purge. */
  CF_ZONE_ID: z.string().min(1).optional(),
  CF_API_TOKEN: z.string().min(1).optional(),
};

/** HMAC key for storefront shopper session tokens and sign-in codes (P2-07c). API only. Never log it. */
export const shopperEnv = {
  STOREFRONT_SHOPPER_SECRET: z.string().min(32),
};

export const chainerEnv = {
  DATABASE_CHAINER_URL: pgUrl,
  AUDIT_CHAIN_INTERVAL_MS: z.coerce.number().int().min(100).max(300_000).default(2000),
};

export const identityDbEnv = {
  DATABASE_IDENTITY_URL: pgUrl,
};

/** apps/api platform-staff transactions: the only role the platform-mode RLS policies apply to (ADR 0051). */
export const platformDbEnv = {
  DATABASE_PLATFORM_URL: pgUrl,
};

/** apps/mcp-store tool reads and writes: its own least-privilege role (ADR 0052). It does not take DATABASE_URL. */
export const storeMcpDbEnv = {
  DATABASE_STORE_MCP_URL: pgUrl,
  DATABASE_POOL_MAX: databaseEnv.DATABASE_POOL_MAX,
};

/** apps/mcp-platform: its own least-privilege role (ADR 0056). It does not take DATABASE_URL. */
export const platformMcpDbEnv = {
  DATABASE_PLATFORM_MCP_URL: pgUrl,
  DATABASE_POOL_MAX: databaseEnv.DATABASE_POOL_MAX,
};

/** apps/mcp-store: the role that can read the OAuth grant and nothing else in the identity schema (ADR 0049). */
export const mcpIdentityDbEnv = {
  DATABASE_MCP_IDENTITY_URL: pgUrl,
};
