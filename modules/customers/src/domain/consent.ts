export interface ConsentRecord<P extends string = string> {
  readonly id: string;
  readonly purpose: P;
  readonly granted: boolean;
  readonly recordedAt: Date;
}

/** The latest record per purpose (ties by id, ids are time-ordered UUIDv7). Output is sorted by purpose. */
export function currentConsents<R extends ConsentRecord>(records: readonly R[]): R[] {
  const latest = new Map<string, R>();
  for (const r of records) {
    const have = latest.get(r.purpose);
    const t = r.recordedAt.getTime();
    const ht = have?.recordedAt.getTime() ?? -Infinity;
    if (have === undefined || t > ht || (t === ht && r.id > have.id)) latest.set(r.purpose, r);
  }
  return [...latest.values()].sort((a, b) => (a.purpose < b.purpose ? -1 : 1));
}
