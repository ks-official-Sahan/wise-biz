import { nodeRedisHit } from "@wise-biz/rate-limit";

import type { KernelRedis } from "./types.ts";

/** Structural slice of the node-redis client (tests can pass a fake). */
export interface NodeRedisLike {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options: { expiration: { type: "EX"; value: number }; condition?: "NX" },
  ): Promise<unknown>;
  multi: Parameters<typeof nodeRedisHit>[0]["multi"];
}

export function nodeRedisKernel(client: NodeRedisLike): KernelRedis {
  return {
    get: (key) => client.get(key),
    async set(key, value, ttlSeconds) {
      await client.set(key, value, { expiration: { type: "EX", value: ttlSeconds } });
    },
    async claim(key, ttlSeconds) {
      const reply = await client.set(key, "1", {
        expiration: { type: "EX", value: ttlSeconds },
        condition: "NX",
      });
      return reply === "OK";
    },
    hit: nodeRedisHit(client),
  };
}
