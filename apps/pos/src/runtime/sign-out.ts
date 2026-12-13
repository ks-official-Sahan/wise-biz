/**
 * Sign-out. The unsynced check runs first; when it throws nothing changes. After sync stops, a second check and the
 * close are queued back to back on the local database (its queue runs jobs in arrival order, and close refuses any job
 * queued after it), so a sale is either counted by that check or refused, never deleted unseen. The database is
 * deleted only when that check ran against it (a live sync client); one this run never synced keeps its file for
 * support. Any failure after the close reopens it (`reopen`), so the till works again and sign-out can be retried.
 * The identity goes last: the file name comes from it.
 */
export async function signOutDevice(s: {
  readonly outbox: { assertSafeToSignOut: () => Promise<void> } | undefined;
  readonly db: { close: () => Promise<void> } | undefined;
  readonly stop: () => Promise<void>;
  readonly wipe: () => Promise<void>;
  readonly reopen: () => Promise<void>;
  readonly clearVault: () => Promise<void>;
}): Promise<void> {
  await s.outbox?.assertSafeToSignOut();
  await s.stop();
  // No await between these two calls: the check's query must be queued before the close.
  const settled = Promise.allSettled([s.outbox?.assertSafeToSignOut(), s.db?.close()]);
  try {
    for (const r of await settled) if (r.status === "rejected") throw r.reason;
    if (s.outbox !== undefined) await s.wipe();
  } catch (e) {
    await s.reopen();
    throw e;
  }
  await s.clearVault();
}

/** Overlapping calls share the running call's promise; a call after it settles runs again. */
export function singleFlight(fn: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  return () =>
    (running ??= fn().finally(() => {
      running = undefined;
    }));
}
