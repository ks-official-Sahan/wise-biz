import type { StorageAdapter } from "@wise-biz/sync";

/**
 * Sign-out order. The unsynced check runs first and stops everything when it throws. It runs again after sync stops,
 * because a sale can land in between; then sync resumes and sign-out fails. The database is deleted only when that
 * check ran against it (a live sync client), so a database this run never synced keeps its file for support. The
 * identity goes last: the file name comes from it, so a failed delete leaves a retry possible.
 */
export async function signOutDevice(s: {
  readonly outbox: { assertSafeToSignOut: () => Promise<void> } | undefined;
  readonly stop: () => Promise<void>;
  readonly resume: () => Promise<void>;
  readonly storage: StorageAdapter | undefined;
  readonly wipe: () => Promise<void>;
  readonly clearVault: () => Promise<void>;
}): Promise<void> {
  await s.outbox?.assertSafeToSignOut();
  await s.stop();
  try {
    await s.outbox?.assertSafeToSignOut();
  } catch (e) {
    await s.resume();
    throw e;
  }
  await s.storage?.close();
  if (s.outbox !== undefined) await s.wipe();
  await s.clearVault();
}
