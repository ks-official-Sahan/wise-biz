import type { ConfirmationStore } from "@wise-biz/mcp-core";

/** `ConfirmationStore` over a node-redis client. GETDEL makes a token single-use. */
export function nodeRedisConfirmations(client: {
  set(
    key: string,
    value: string,
    options: { expiration: { type: "PX"; value: number } },
  ): Promise<unknown>;
  getDel(key: string): Promise<unknown>;
}): ConfirmationStore {
  return {
    async put(key, value, ttlMs) {
      await client.set(key, value, { expiration: { type: "PX", value: ttlMs } });
    },
    async take(key) {
      const value = await client.getDel(key);
      return typeof value === "string" ? value : null;
    },
  };
}
