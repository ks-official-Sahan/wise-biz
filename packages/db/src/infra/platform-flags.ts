/**
 * The platform write kill switch, read inside the write's own transaction and never cached. The function share-locks
 * the flag row until that transaction ends, so a flip waits for in-flight writes (infra 0008). Call it before taking
 * row locks on anything a flip updates.
 */
export async function platformWritesEnabled(client: {
  query(sql: string): Promise<{ rows: unknown[] }>;
}): Promise<boolean> {
  const r = await client.query("select infra.platform_writes_enabled() as enabled");
  return (r.rows[0] as { enabled?: unknown } | undefined)?.enabled === true;
}
