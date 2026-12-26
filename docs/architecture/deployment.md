# Deployment, CI/CD, operations

## Environments

| Env | Purpose | Data |
|---|---|---|
| local | `docker compose up`: Postgres 18, Redis, Redpanda, MinIO, Mailpit, nginx | Seeds |
| preview | Per PR: console/storefront preview, API on ephemeral DB branch (Neon branching) | Seeds |
| staging | Production-like; load tests; mobile internal builds | Anonymized snapshot |
| production | Multi-AZ region; second region warm standby (P2) | Real |

## Containers

- One Dockerfile per app, multi-stage, `node:<lts>-slim` base, non-root user, read-only FS, healthcheck endpoint `/health` (liveness) and `/ready` (DB + Redis + broker).
- `infra/docker/compose.yaml` for dev; `infra/k8s/` (Helm) when moving beyond a few nodes. Start on a container platform (Fly/Render/ECS/DigitalOcean App Platform) — no Kubernetes until needed.

## Local setup

```bash
cp .env.example .env      # dev values match compose; never reuse them anywhere else
pnpm infra:up             # postgres, redis, rustfs (S3), mailpit; pnpm infra:up:kafka adds redpanda
pnpm env:check            # .env.example matches the code schemas (@wise-biz/env)
pnpm db:psql              # psql as wb_app (RLS applies; NOBYPASSRLS)
```

| Service | Host port | Notes |
|---|---|---|
| Postgres 18 + pgvector | 5432 | DB `wise_biz`; roles `wb_migrator` (owns schemas, runs migrations), `wb_app` (runtime, `NOSUPERUSER NOBYPASSRLS`) and the other runtime roles (`001-roles-db.sql`); extensions `pgcrypto`, `pg_trgm`, `vector`, `pg_stat_statements` |
| Redis 8 | 6379 | |
| Redpanda | 19092 (Kafka) | Profile `kafka`; Console on 8080 |
| RustFS (S3-compatible) | 9000 (S3), 9001 (console) | Bucket `wise-biz` created by one-shot `storage-init` (aws-cli). MinIO images are no longer published; any S3 API works |
| Mailpit | 1025 (SMTP), 8025 (UI) | All local mail lands here |

`pnpm infra:down` stops containers and keeps data; `pnpm infra:reset` asks for confirmation, then deletes volumes so `infra/docker/postgres/init/*.sql` runs again (init SQL runs only on an empty volume). Apps read env only through `@wise-biz/env` (`defineEnv`), which fails fast naming invalid keys, never values; production also runs `assertProductionEnv()`.

## nginx

- TLS termination (self-host), HTTP/2 + HTTP/3, gzip/brotli.
- `proxy_cache` micro-cache for public GETs (storefront JSON, catalog images) 1–5 s, `proxy_cache_lock on`, `stale-while-revalidate`.
- Never cache authenticated responses (`Cache-Control: private, no-store` from API).
- Rate limit zones as a second line after the edge.
- `apps/realtime` (SSE, `GET /v1/stream`): `proxy_buffering off`, `proxy_read_timeout 1h`, `proxy_http_version 1.1`, no `gzip` on `text/event-stream`; the service sends `: ping` every 25 s and closes streams after 5 min (clients reconnect with a new ticket). Scale by adding instances (no database, no sticky sessions); alert on `/ready` 503.

## Cloudflare

- DNS, WAF, bot management, DDoS.
- `apps/edge` Worker: route by path (`/v1/*` → API origin, future `/v1/insights/*` → Django), pre-verify device signatures, coarse rate limiting (KV/Durable Objects), shortlinks (`/s/:code` from KV), storefront edge cache with tag purge.
- R2 for media and backups (via media-kit).
- Cloudflare Access + Tunnel in front of the platform console and platform MCP.
- Workers-compatible modules (pure Hono + `@wise-biz/contracts`) can run at edge later; the transactional core stays in-region near Postgres.

## CI (GitHub Actions)

| Workflow | Trigger | Steps |
|---|---|---|
| `ci.yml` | PR | install (pnpm cache) → turbo affected: lint, typecheck, unit tests, contract tests, dependency-cruiser boundaries, migration check on fresh DB (schema diff = 0), package tarball verify (Sahan `verify:packages`) |
| `security.yml` | PR + nightly | `pnpm audit`, CodeQL, gitleaks, Trivy image scan, license check |
| `e2e.yml` | PR (affected apps) | Playwright (console, storefront, POS web), API integration tests with compose services |
| `mobile.yml` | main + tags | EAS Build (Android AAB/APK, iOS), EAS Update channels (`staging`, `production`) for JS-only fixes; Maestro smoke on device farm |
| `desktop.yml` | tags | electron-builder: Windows (NSIS, signed), macOS (dmg, notarized), Linux (AppImage, deb); auto-update feed |
| `deploy.yml` | main → staging; tag → production | build images → push → migrate (expand) → blue/green or rolling → smoke → migrate (contract, later release) |
| `load.yml` | nightly | k6 against staging, budget check |

Branch protection: required checks, 1 review, signed commits for release tags. Conventional commits → changesets for package versions.

### Branch protection checklist (`master`)

Set in GitHub → Settings → Rules → Rulesets (target: default branch):

- [ ] Require a pull request; 1 approving review; dismiss stale approvals on push; CODEOWNERS review required.
- [ ] Required status checks (strict, branch up to date): `CI / check`, `CI / actionlint`, `Security / audit`, `Security / gitleaks`, `Security / codeql`, `Security / licenses`, `Security / dependency-review`.
- [ ] Require linear history (squash or rebase merge only; disable merge commits).
- [ ] Block force pushes and deletion; no bypass list except the release bot.
- [ ] Require signed commits on release tags (tag ruleset `v*`).
- [ ] Actions settings: default `GITHUB_TOKEN` read-only; "Allow actions created by GitHub" + SHA-pinned third-party only; fork PR workflows need approval.

Workflows pin every third-party action to a commit SHA (Renovate `helpers:pinGitHubActionDigests` keeps them current). No workflow uses `pull_request_target`.

## Database operations

- Migrations: expand/contract only. Never drop or rename in the same release that stops using a column.
- Backups: provider PITR (≥ 7 days) + nightly `pg_dump` per schema to R2 (encrypted, 35-day retention, monthly kept 1 year) + per-tenant export on demand (ZIP of NDJSON/CSV + media manifest).
- Restore drill quarterly into staging; document RTO achieved.
- Tenant-level restore: from per-tenant export or from platform MCP snapshots for small scopes.

### Release that adds `wb_platform` (ADR 0051)

Order, per database:

1. **Before the migrations**, create the role and save its URL as `DATABASE_PLATFORM_URL` (pooled host). The migrations grant to the role and fail without it. Neon: run `provision-neon` again (`docs/runbooks/neon.md`). Compose stack: add `WB_PLATFORM_PASSWORD` to `.env.stack.db-roles` and `DATABASE_PLATFORM_URL` to `.env.stack.api` by hand (`stack:env --force` would also replace the keys that protect stored data). Self-hosted: create the role (SQL below, as the database owner), add the variable to `.env.prod` and run `split-env-prod.mts`.

   ```sql
   CREATE ROLE wb_platform WITH LOGIN PASSWORD '<WB_PLATFORM_PASSWORD>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 20;
   ALTER ROLE wb_platform SET statement_timeout = '15s';
   ALTER ROLE wb_platform SET idle_in_transaction_session_timeout = '30s';
   GRANT CONNECT ON DATABASE wise_biz TO wb_platform;
   ```

2. Run the migrations (billing 0012, infra 0006, audit 0005). If one stops with a lock timeout, nothing from that file was applied: run the migrations again.
3. Deploy the new API at once.

Between 2 and 3 the old API still runs as `wb_app`. Platform-staff routes break: the plan list shows no features or prices, and plan edits, pay-as-you-go prices, platform settings and every dead-letter route fail with 500. Nothing is changed by those attempts. Tenant routes, the workers and the other platform routes (grants, trials, invoices, suspend) keep working.

Rollback: the old API image can run on the migrated database, with the same platform routes broken. There is no down migration. To get them back on the old image, ship a new forward migration that restores the `wb_app` grants and policy roles; prefer fixing and redeploying the new API.

### Release that adds `wb_platform_mcp` (ADR 0056)

`apps/mcp-platform` checks a Cloudflare Access assertion on every request (ADR 0053) and in production does not start without `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`. It is still in no production compose file or nginx configuration: it is reached through a Cloudflare Tunnel only, set up per `docs/runbooks/platform-mcp-access.md`. **Do not launch it** until that runbook's staging smoke test passes.

The role is still needed now, because the migrations grant to it.

1. **Before the migrations**, create the role and save its URL as `DATABASE_PLATFORM_MCP_URL` (pooled host). The migrations (audit 0008, billing 0015, identity 0009, tenancy 0024) fail without it. Neon: run `provision-neon` again (`docs/runbooks/neon.md`). Compose stack: add `WB_PLATFORM_MCP_PASSWORD` to `.env.stack.db-roles` by hand. Self-hosted: create the role (SQL below, as the database owner).

   ```sql
   CREATE ROLE wb_platform_mcp WITH LOGIN PASSWORD '<WB_PLATFORM_MCP_PASSWORD>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 10;
   ALTER ROLE wb_platform_mcp SET statement_timeout = '15s';
   ALTER ROLE wb_platform_mcp SET idle_in_transaction_session_timeout = '30s';
   GRANT CONNECT ON DATABASE wise_biz TO wb_platform_mcp;
   ```

2. Run the migrations. Nothing is taken from any other role, so running services are unaffected.

### Release that adds `wb_store_mcp` (ADR 0052)

Order, per database:

1. **Before the migrations**, create the role and save its URL as `DATABASE_STORE_MCP_URL` (pooled host). The migrations grant to the role and fail without it. Neon: run `provision-neon` again (`docs/runbooks/neon.md`). Compose stack: add `WB_STORE_MCP_PASSWORD` to `.env.stack` and `.env.stack.db-roles` by hand. Self-hosted: create the role (SQL below, as the database owner) and add the variable to `.env.prod`.

   ```sql
   CREATE ROLE wb_store_mcp WITH LOGIN PASSWORD '<WB_STORE_MCP_PASSWORD>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 50;
   ALTER ROLE wb_store_mcp SET statement_timeout = '15s';
   ALTER ROLE wb_store_mcp SET idle_in_transaction_session_timeout = '30s';
   GRANT CONNECT ON DATABASE wise_biz TO wb_store_mcp;
   ```

2. Run the migrations. If one stops with a lock timeout, nothing from that file was applied: run the migrations again.
3. Deploy the new Store MCP server.

The old Store MCP server keeps working after step 2: nothing is taken from `wb_app`.

## Releases and flags

- Platform MCP sign-in (identity 0007): run the migrations before the new API, which writes `identity.passkey_verifications` on every passkey sign-in. `PLATFORM_MCP_URL` on the API is optional: unset, `/v1/platform-auth` is 404 (`security.md`).
- Platform admin passkeys (identity 0008): run the migrations before the new API, which reads `identity.passkey_permits` when a platform admin adds a passkey. From this release an admin needs a permit for their first passkey (below), and granting the role removes the user's passkeys and sessions (`security.md`).
- Platform console passkey rule: from this release `/v1/platform/*` refuses a platform admin without a passkey sign-in in the last 60 minutes. Before deploying, have an operator ready to create a permit for each admin without a passkey (below); until they add one and sign in with it, they cannot use the platform console. Deploy the console with the API: the old console shows these admins a 404 instead of the passkey page.
- Platform write switch (infra 0008): run the migrations before the new API and workers; both call `infra.platform_writes_enabled()`. It is seeded on. Flip it with `POST /v1/platform/flags/platform-writes` (`security.md`).
- Feature flags per tenant/branch/plan (`@wise-biz/entitlements` reads flags + plan). Kill switches for integrations and MCP writes.
- Mobile: store releases for native changes; OTA (EAS Update) for JS within the same runtime version; minimum version gate via `426`.
- Desktop: staged rollout (10% → 50% → 100%) through update channels.
- Trial extension: one retried across the deploy that moves it to the platform role can apply twice (the 30-day cap still holds). Do not extend trials during that rollout.

## Platform admin passkeys

A platform admin needs an operator's permit to enrol a first passkey, or to replace a lost one. The permit is for one signed-in session and allows one passkey within 15 minutes. The admin signs in to the console, opens `/connect/platform/passkey` and chooses **Add a passkey**. The page shows a session ID. They read it to you through a channel you trust. From a machine with the migrator URL:

```bash
DATABASE_MIGRATOR_URL=... node scripts/passkey-permit.mts <userId> <sessionId> <operator> <reason>
```

It refuses a user who is not a platform admin and a session that is not a live one of theirs, prints no secret and writes an audit row. Only that session can use the permit, so confirm the id with the person themselves: a permit for a session id from anyone else lets that person in. Signing out ends it.

Lost passkey:

1. Confirm the request with the admin through a channel you trust, not only the account's email.
2. The admin signs in with their password, deletes the lost passkey and revokes their other sessions. The console has no screen for either yet: both are `/v1/auth` calls. If the password may be known to someone else, change it first.
3. The admin reads you the session id of the session they are in now. Run the command above.
4. The admin adds the new passkey within 15 minutes, then signs in with it.

Accepted cost: an admin who loses their only passkey cannot recover without someone who has server access.

## Observability

- OpenTelemetry SDK in API, workers, realtime; trace context propagated through Kafka headers.
- Logs JSON with `requestId`, `tenantId`, `deviceId`, never PII/secrets.
- Metrics: RED per route, outbox lag, consumer lag, sync queue depth per tenant, device online ratio, p95 checkout timings reported by devices.
- Alerts: SLO burn rate, outbox (relay) lag > 30 s, consumer lag p95 > 5 s, DLQ growth (event-bus rules: `infra/observability/alerts/event-bus.rules.yml`), device fleet offline spikes, auth failure spikes.
- Client errors: Sentry (POS, desktop, console, storefront) with PII scrubbing.

## Desktop terminal (apps/desktop)

- Build the POS web export first (`pnpm -F @wise-biz/pos export:web` with `EXPO_PUBLIC_API_URL` set to the production API), then `WISE_BIZ_RELEASE=1 WISE_BIZ_API_URL=https://api.example.com pnpm -F @wise-biz/desktop build`. The API origin goes into the CSP `connect-src`; a release build refuses a non-https URL.
- `pnpm -F @wise-biz/desktop run package` makes an unpacked app for the current OS, `dist` makes the installers (NSIS on Windows, dmg and zip on macOS, AppImage and deb on Linux), `package:smoke` starts the unpacked app and checks the fuses and that the app starts and stays up (no debugging port: a packaged build refuses it). Build each OS on its own runner; cross-building is not supported for signing and notarization.
- Fuses are flipped in `scripts/after-pack.mjs`: no run-as-node, no `NODE_OPTIONS`, no Node inspector, app code only from the signed asar with integrity validation, encrypted cookies.
- Signing (placeholders in `electron-builder.yml`, secrets only in CI): Windows `WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD` (or Azure Trusted Signing); macOS `CSC_LINK`, `CSC_KEY_PASSWORD` and notarization with `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. Never ship an unsigned installer.
- Updates: static feed (S3 or any HTTPS host) next to the installers. `latest.yml` is production, `staging.yml` is staging; replace the placeholder `publish.url` per environment with `--config.publish.url=...`, and publish staging builds with `--config.publish.channel=staging`. A terminal picks its channel from `WISE_BIZ_UPDATE_CHANNEL` (default production). Updates download in the background and install on the next quit; the updater never downgrades.
- Kiosk hardening the app cannot do: disable the Windows key and Task Manager with an OS policy or a shell replacement (Windows assigned access / kiosk mode), run the terminal as a standard user, and set auto-login for the till account.
- Runtime data lives in the OS profile (`%APPDATA%/@wise-biz/desktop`): `wise-biz-<device>.db`, `identity.bin` (encrypted with the OS credential store), `hardware.json`, `display.json`, `kiosk.json`. Back up nothing from it: a terminal re-enrols and re-syncs.
