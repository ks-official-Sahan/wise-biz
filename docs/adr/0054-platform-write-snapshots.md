# 0054. Snapshots and restore for platform writes

Status: Accepted
Date: 2026-12-25

## Context
Platform staff change tenant data. A wrong change needs a safe way back that does not edit history.

## Decision
- A restorable write stores, in its own transaction, a snapshot in `audit.snapshots`: per row the before-image of the columns the command owns and a hash of the after-image. Stored values are captured as they are, so encrypted columns stay ciphertext.
- The engine (`packages/db/src/audit/snapshots.ts`) reads and writes only the snapshot and the audit row. The owning module supplies `capture` (lock and read) and `restore` (write back).
- Restore is a new command, not an undo of history. It compares each current hash with the after-hash, refuses on any difference, and otherwise writes its own snapshot of the same kind, so it can be restored too.
- Counters that clients expect to only rise (`entitlements_version`) and `updated_at` are neither captured nor restored; a restore bumps the version.
- The audit link is `(tenant_id, at, public_id)`. `wb_platform` has no `SELECT` on the audit log, so the audit row's `public_id` is the snapshot id; the link is checked with `audit.snapshot_linked()`, which returns only a boolean.
- Restorable kinds are a code allowlist. The first is trial extension.

## Mode gap
A restore that shortens a trial is destructive by effect. Until P2-11c (#63) it runs with one admin. P2-11c must put it behind the two-person rule.

## Consequences
- A trial restore is refused when the tenant is no longer on a trial or the old end is past the 30-day cap. Errors and the restore's audit row name keys and fields, never values.
- A new restorable write needs a kind, a `Restorable` in its module and column grants for `wb_platform`.
- Restore repairs rows only. Events already delivered are not recalled; the restore publishes new ones.
- Snapshots live 90 days. After that a write can only be corrected by hand.
- A kind that captures personal data needs an erasure answer first.
