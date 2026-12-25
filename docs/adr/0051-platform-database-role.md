# 0051. Platform writes use their own database role

Status: Accepted
Date: 2026-12-25

## Context
Platform-staff transactions (`withPlatformTx`) need their own database identity, so that their policies and grants are held by one role.

## Decision
- Every policy that tests `app.platform` applies `TO wb_platform`. `rls-check` fails on any that applies to another role.
- `wb_platform` is a login role (`NOBYPASSRLS`, limit 20, no default privileges). `apps/api` holds a separate pool for it (`DATABASE_PLATFORM_URL`) and passes it only to billing's and infra's platform routes. There is no fallback to the `wb_app` pool.
- A platform transaction switches to tenant scope to bump subscriptions, audit and publish, so the role also has the column grants for exactly those statements (billing 0012, infra 0006, audit 0005).
- `wb_app` lost its writes on `plan_features`, `plan_prices`, `plan_unit_prices` and `settings`, and all access to `infra.dead_letters`.

## Consequences
- One more secret and up to 3 connections per API replica.
- A new platform statement needs a grant in the owning module's migration.
- Platform handlers that only run a tenant-scoped command still use `wb_app`.
