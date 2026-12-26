import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { isUuidv7, uuidv7 } from "@wise-biz/ids";
import { MailError } from "@wise-biz/mailer";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, twoFactor } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/node-postgres";

import { createPasskeyEnrolment } from "./passkey-enrolment.ts";
import { checkPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "./password-policy.ts";
import {
  AUTHORIZATION_PATHS,
  createPlatformAuth,
  namesPlatform,
  withoutPlatform,
} from "./platform-auth.ts";
import * as schema from "./schema.ts";

import type { PlatformAuthOptions } from "./platform-auth.ts";
import type { Mailer, MailMessage } from "@wise-biz/mailer";
import type { BetterAuthOptions } from "better-auth";
import type pg from "pg";

export interface IdentitySession {
  sessionId: string;
  userId: string;
  /** Lower-cased. Read from the user row at session resolution. */
  email: string;
  emailVerified: boolean;
  activeTenantId: string | null;
  expiresAt: Date;
}

export interface IdentityPort {
  getSession(headers: Headers): Promise<IdentitySession | null>;
  /** Matches the session on id AND owner, so one user can never move another user's session. */
  setActiveTenant(sessionId: string, userId: string, tenantId: string | null): Promise<void>;
  /** Names of these users in one query (users_pkey). Unknown ids are left out. */
  displayNames(userIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** Better Auth handler, mounted at /v1/auth/*. */
  handler(req: Request): Promise<Response>;
  /** The platform-staff authorization server, mounted at /v1/platform-auth/*. Absent unless configured. */
  platformHandler?: (req: Request) => Promise<Response>;
}

export interface CreateIdentityOptions {
  /** Pool connected as wb_identity (the only role with access to the identity schema). */
  pool: pg.Pool;
  secret: string;
  baseURL: string;
  trustedOrigins: string[];
  /** Sends verification and second-factor mail. Never awaited on the request path. */
  mailer: Mailer;
  /** Console origin, shown in mail so users know where to sign in. */
  consoleUrl: string;
  /** WebAuthn relying-party id (a hostname, e.g. "localhost" in dev). */
  rpId: string;
  /** WebAuthn origins allowed to run ceremonies (exact match, scheme + host + port). */
  rpOrigins: string[];
  /** Turns this instance into the OAuth 2.1 server for MCP clients (docs/adr/0049). Absent: no OAuth routes. */
  mcp?: McpAuthOptions;
  /** Adds the platform-staff authorization server (docs/adr/0055). Absent: none. */
  platform?: PlatformAuthOptions;
  /**
   * The kernel's platform-admin lookup, at request time. It gates passkey enrolment (with or without `platform`) and
   * the platform issuer (docs/adr/0055). An error refuses the request.
   */
  isPlatformAdmin: (userId: string) => Promise<boolean>;
  /** Runs after a password reset: the composition root revokes the user's connected MCP clients. */
  onPasswordReset?: (userId: string) => Promise<void>;
  /** Where a failed mail send is logged (the app's pino logger). Gets the mail kind and error class only. */
  logger: { error(obj: object, msg: string): void };
}

export const SESSION_COOKIE_NAME = "__Host-wb_session";
export const AUTH_BASE_PATH = "/v1/auth";
/** Two-factor routes the email-OTP-only design does not use (relative to AUTH_BASE_PATH). */
export const DISABLED_TWO_FACTOR_PATHS = [
  "/two-factor/get-totp-uri",
  "/two-factor/verify-totp",
  "/two-factor/generate-backup-codes",
  "/two-factor/verify-backup-code",
] as const;
/**
 * The ONLY header Better Auth reads the client IP from (sessions.ip_address). The API kernel overwrites it with the
 * IP it derived under TRUST_PROXY_HOPS and strips any client-sent value, so the stored address is not spoofable.
 */
export const CLIENT_IP_HEADER = "x-wb-client-ip";

const SESSION_EXPIRES_IN_SECONDS = 12 * 60 * 60;
const SESSION_UPDATE_AGE_SECONDS = 60 * 60;
const VERIFICATION_EXPIRES_IN_SECONDS = 60 * 60;
const OTP_DIGITS = 6;
/** Better Auth's otpOptions.period is in minutes. */
const OTP_PERIOD_MINUTES = 3;
const OTP_ALLOWED_ATTEMPTS = 5;
const ISSUER = "wise-biz";
const PASSKEY_RP_NAME = "wise-biz";

// Paths whose body carries a new password to be checked against the policy.
/** authenticatorData layout: rpIdHash (32 bytes), then the flags byte; bit 0x04 = UV (user verified). */
const AUTH_DATA_FLAGS_OFFSET = 32;
const AUTH_DATA_FLAG_UV = 0x04;

/**
 * True when the WebAuthn assertion's authenticatorData carries the UV flag. These are the exact bytes the plugin then
 * signature-checks, so a client cannot set the flag without the authenticator signing it.
 */
function assertionUserVerified(body: unknown): boolean {
  const data = (body as { response?: { response?: { authenticatorData?: unknown } } } | undefined)
    ?.response?.response?.authenticatorData;
  if (typeof data !== "string") return false;
  const flags = Buffer.from(data, "base64url")[AUTH_DATA_FLAGS_OFFSET];
  return flags !== undefined && (flags & AUTH_DATA_FLAG_UV) !== 0;
}

const PASSWORD_FIELD_BY_PATH: Readonly<Record<string, string>> = {
  "/sign-up/email": "password",
  "/change-password": "newPassword",
  "/reset-password": "newPassword",
};

/**
 * Fire-and-forget mail. The caller answers its request without waiting for the provider, so a slow or failing mail
 * path cannot leak whether an address exists. A failure is logged with its error class only: no address, subject,
 * body, token or code.
 */
function sendInBackground(
  mailer: Mailer,
  logger: CreateIdentityOptions["logger"],
  kind: "verification" | "second-factor",
  msg: MailMessage,
): void {
  Promise.resolve()
    .then(() => mailer.send(msg))
    .catch((err: unknown) => {
      const errorClass = err instanceof MailError ? err.errorClass : "unknown";
      logger.error({ kind, errorClass }, "identity mail not delivered");
    });
}

export interface McpAuthOptions {
  /** Public URL of the MCP server; the audience of every access token. HTTPS except on loopback. */
  resource: string;
  loginPage: string;
  consentPage: string;
  /** Where a signed-in user with no active business picks one, before consent. */
  tenantPage: string;
}

const MCP_ACCESS_TOKEN_SECONDS = 10 * 60;

/** A grant is for one business: the session's active tenant at consent time. */
function sessionTenant(session: Record<string, unknown>): string | undefined {
  return isUuidv7(session.activeTenantId) ? session.activeTenantId : undefined;
}

function mcpPlugins(o: McpAuthOptions) {
  return [
    // The plugin's session-JWT shortcuts are off: access tokens come only from the OAuth token endpoint.
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      resource: o.resource,
      loginPage: o.loginPage,
      consentPage: o.consentPage,
      // Open registration (owner decision 2026-12-24): MCP clients are public and use PKCE.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      // MCP clients often omit application_type; a loopback redirect then means a native app.
      clientRegistrationDefaultApplicationType: "infer",
      accessTokenExpiresIn: MCP_ACCESS_TOKEN_SECONDS,
      postLogin: {
        page: o.tenantPage,
        shouldRedirect: ({ session }) => sessionTenant(session) === undefined,
        consentReferenceId: ({ session }) => sessionTenant(session),
      },
      customAccessTokenClaims: ({ referenceId }) =>
        isUuidv7(referenceId) ? { tenant_id: referenceId } : {},
    }),
  ];
}

export function createIdentity(opts: CreateIdentityOptions): IdentityPort {
  const db = drizzle(opts.pool, { schema });

  const adapterConfig: Parameters<typeof drizzleAdapter>[1] = {
    provider: "pg",
    schema: {
      users: schema.users,
      sessions: schema.sessions,
      accounts: schema.accounts,
      verifications: schema.verifications,
      // Model names below are the ones passed to the plugins (twoFactorTable, passkey modelName).
      two_factors: schema.twoFactors,
      passkeys: schema.passkeys,
      jwks: schema.jwks,
      oauthClient: schema.oauthClients,
      oauthResource: schema.oauthResources,
      oauthClientResource: schema.oauthClientResources,
      oauthRefreshToken: schema.oauthRefreshTokens,
      oauthAccessToken: schema.oauthAccessTokens,
      oauthConsent: schema.oauthConsents,
      oauthClientAssertion: schema.oauthClientAssertions,
    },
  };

  // Common to both authorization servers: same secret, tables, session cookie and rules.
  const shared = {
    appName: "wise-biz",
    baseURL: opts.baseURL,
    secret: opts.secret,
    // A wildcard would let any site pass Better Auth's own CSRF check; never forward one.
    trustedOrigins: opts.trustedOrigins.filter((o) => o !== "*"),
    database: drizzleAdapter(db, adapterConfig),
    user: { modelName: "users" },
    session: {
      modelName: "sessions",
      expiresIn: SESSION_EXPIRES_IN_SECONDS,
      updateAge: SESSION_UPDATE_AGE_SECONDS,
      cookieCache: { enabled: false },
      additionalFields: {
        // Written only by IdentityPort.setActiveTenant, never by a client.
        activeTenantId: { type: "string", required: false, input: false },
      },
    },
    account: { modelName: "accounts" },
    verification: { modelName: "verifications" },
    // The kernel rate-limits sign-in/sign-up (Redis, fail closed).
    rateLimit: { enabled: false },
    // Pinned: Better Auth's info/debug lines include email addresses (PII never reaches logs).
    logger: { level: "warn" },
    advanced: {
      database: { generateId: () => uuidv7() },
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      // false: Better Auth must not prepend "__Secure-" (it would yield "__Secure-__Host-..."). The Secure attribute
      // is forced below instead.
      useSecureCookies: false,
      // Every other Better Auth cookie (two-factor, trust-device, passkey challenge, dont-remember) gets the same
      // attributes as the session cookie instead of the library default (no Secure, SameSite=Lax).
      defaultCookieAttributes: { secure: true, httpOnly: true, sameSite: "strict", path: "/" },
      cookies: {
        session_token: {
          name: SESSION_COOKIE_NAME,
          attributes: { secure: true, httpOnly: true, sameSite: "strict", path: "/" },
        },
      },
    },
  } satisfies BetterAuthOptions;

  const enrolment = createPasskeyEnrolment({
    pool: opts.pool,
    db,
    adapterConfig,
    isPlatformAdmin: opts.isPlatformAdmin,
  });

  const auth = betterAuth({
    ...shared,
    database: enrolment.adapter(
      opts.platform ? withoutPlatform(shared.database, opts.platform) : shared.database,
    ),
    basePath: AUTH_BASE_PATH,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      // Unverified accounts cannot sign in. Sign-up answers the same way for new and existing emails (Better Auth's
      // generic duplicate response), and never auto-signs-in: the user must follow the emailed link first.
      requireEmailVerification: true,
      autoSignIn: false,
      // Deleting the sessions also deletes their passkey verifications (cascade).
      revokeSessionsOnPasswordReset: true,
      onPasswordReset: async ({ user }) => {
        await opts.onPasswordReset?.(user.id);
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      expiresIn: VERIFICATION_EXPIRES_IN_SECONDS,
      autoSignInAfterVerification: false,
      sendVerificationEmail: ({ user, url }) => {
        sendInBackground(opts.mailer, opts.logger, "verification", {
          to: user.email,
          subject: "Confirm your wise-biz email",
          text: [
            "Confirm your email address to finish setting up your wise-biz account:",
            "",
            url,
            "",
            "The link expires in one hour. If you did not sign up, ignore this email.",
            `Sign in at ${opts.consoleUrl}.`,
          ].join("\n"),
        });
        // Resolved at once: Better Auth awaits this callback, the mail itself is not awaited.
        return Promise.resolve();
      },
    },
    // The second factor is an emailed code only. The plugin's TOTP and backup-code routes have no UI, so they answer
    // 404 instead of offering a factor (or a bypass of the emailed code) nobody set up.
    disabledPaths: [
      ...DISABLED_TWO_FACTOR_PATHS,
      // /oauth2/delete-consent would revoke without an audit row: revoking goes through /v1/mcp-grants/revoke.
      ...(opts.mcp ? ["/token", "/oauth2/delete-consent"] : []),
    ],
    plugins: [
      twoFactor({
        issuer: ISSUER,
        // Model name for the plugin table; mapped to identity.two_factors in the drizzle adapter above.
        twoFactorTable: "two_factors",
        // Per account, across challenges and factors: a new sign-in must not buy a new budget of OTP guesses. Pinned
        // (these are the 1.7.12 defaults) so a library upgrade cannot loosen it silently.
        accountLockout: { enabled: true, maxFailedAttempts: 10, durationSeconds: 15 * 60 },
        // skipVerificationOnEnable stays false: enabling is confirmed by an emailed code from the signed-in session, so
        // a typo in the account email cannot lock the user out.
        otpOptions: {
          digits: OTP_DIGITS,
          period: OTP_PERIOD_MINUTES,
          allowedAttempts: OTP_ALLOWED_ATTEMPTS,
          // Only the hash of the code is stored (verifications.value).
          storeOTP: "hashed",
          sendOTP: ({ user, otp }) => {
            sendInBackground(opts.mailer, opts.logger, "second-factor", {
              to: user.email,
              subject: "Your wise-biz sign-in code",
              text: [
                `Your wise-biz code is ${otp}.`,
                `It expires in ${String(OTP_PERIOD_MINUTES)} minutes.`,
                "If you did not try to sign in, change your password.",
              ].join("\n"),
            });
          },
        },
      }),
      passkey({
        rpID: opts.rpId,
        rpName: PASSKEY_RP_NAME,
        origin: opts.rpOrigins.filter((o) => o !== "*"),
        // Registration also runs Better Auth's fresh-session check (re-auth within freshAge).
        registration: { requireSession: true },
        // UV = PIN or biometrics. A passkey is a full sign-in on its own (no email OTP), so possession alone is not
        // enough: "required" makes the plugin refuse an assertion without UV. The hook below refuses it first, with a
        // code the console can show.
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
        schema: { passkey: { modelName: "passkeys" } },
      }),
      ...(opts.mcp ? mcpPlugins(opts.mcp) : []),
    ],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        await enrolment.before(ctx);
        if (
          opts.platform &&
          AUTHORIZATION_PATHS.has(ctx.path) &&
          namesPlatform(opts.platform, ctx.query, ctx.body)
        ) {
          return Promise.reject(new APIError("NOT_FOUND"));
        }
        if (ctx.path === "/passkey/verify-authentication") {
          if (assertionUserVerified(ctx.body)) return Promise.resolve();
          return Promise.reject(
            new APIError("UNAUTHORIZED", {
              code: "USER_VERIFICATION_REQUIRED",
              message: "Passkey sign-in needs user verification (PIN or biometrics).",
            }),
          );
        }
        const field = PASSWORD_FIELD_BY_PATH[ctx.path];
        if (field === undefined) return Promise.resolve();
        const body = ctx.body as Record<string, unknown> | undefined;
        const password = body?.[field];
        if (typeof password !== "string") return Promise.resolve(); // schema validation reports the shape error
        const email = typeof body?.email === "string" ? body.email : null;
        const name = typeof body?.name === "string" ? body.name : null;
        const check = checkPassword(password, { email, name });
        if (!check.ok) {
          return Promise.reject(
            new APIError("BAD_REQUEST", {
              code: "WEAK_PASSWORD",
              message: check.problems.join(" "),
            }),
          );
        }
        return Promise.resolve();
      }),
      // The passkey sign-in (user verification already enforced above) marks the session it created. Nothing else
      // writes this table. The database clock stamps the row.
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/passkey/verify-authentication") return;
        const created = ctx.context.newSession;
        if (!created) return;
        await opts.pool.query(
          "INSERT INTO identity.passkey_verifications (session_id, user_id) VALUES ($1, $2)",
          [created.session.id, created.user.id],
        );
      }),
    },
  });

  if (opts.platform && opts.platform.resource === opts.mcp?.resource) {
    throw new TypeError("The platform and store MCP resources must differ");
  }

  return {
    async getSession(headers) {
      let result;
      try {
        result = await auth.api.getSession({ headers });
      } catch (err) {
        // A missing/tampered/invalid cookie is a client error (4xx APIError) -> no session. Anything else (pool or
        // driver failure, bug) is infrastructure: rethrow so the caller answers 5xx and NEVER treats it as anonymous.
        if (err instanceof APIError && err.statusCode < 500) return null;
        throw err;
      }
      if (!result) return null;
      const s = result.session as typeof result.session & { activeTenantId?: unknown };
      if (s.expiresAt.getTime() <= Date.now()) return null;
      return {
        sessionId: s.id,
        userId: s.userId,
        email: result.user.email.toLowerCase(),
        emailVerified: result.user.emailVerified,
        activeTenantId: isUuidv7(s.activeTenantId) ? s.activeTenantId : null,
        expiresAt: s.expiresAt,
      };
    },
    async setActiveTenant(sessionId, userId, tenantId) {
      await opts.pool.query(
        "UPDATE identity.sessions SET active_tenant_id = $2, updated_at = now() WHERE id = $1 AND user_id = $3",
        [sessionId, tenantId, userId],
      );
    },
    async displayNames(userIds) {
      const res = await opts.pool.query<{ id: string; name: string }>(
        "SELECT id, name FROM identity.users WHERE id = ANY($1::uuid[])",
        [[...userIds]],
      );
      return new Map(res.rows.map((r) => [r.id, r.name]));
    },
    handler: (req) => enrolment.run(() => auth.handler(req)),
    ...(opts.platform && {
      platformHandler: createPlatformAuth(shared, opts.pool, {
        ...opts.platform,
        isPlatformAdmin: opts.isPlatformAdmin,
      }),
    }),
  };
}
