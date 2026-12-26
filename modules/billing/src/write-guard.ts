import { platformWritesEnabled } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import { platformWriteBuckets, takeCost } from "@wise-biz/rate-limit";

import type { TxHandle } from "@wise-biz/db";
import type { CapStore } from "@wise-biz/rate-limit";

/**
 * Write cap, then kill switch (the threat model's guard order), for a new (not replayed) platform write. Call it inside
 * the write transaction: a refusal rolls back, so nothing is written. `cost` is the number of rows for a bulk call. No
 * store or a failing one refuses.
 */
export async function guardPlatformWrite(
  tx: TxHandle,
  opts: { writeCap: CapStore | undefined; userId: string; cost?: number },
): Promise<void> {
  let retryAfterMs: number;
  try {
    retryAfterMs = await takeCost(opts.writeCap, platformWriteBuckets(opts.userId), opts.cost ?? 1);
  } catch (cause) {
    throw new DomainError("RATE_LIMIT_UNAVAILABLE", "Service temporarily unavailable", { cause });
  }
  if (retryAfterMs > 0)
    throw new DomainError("RATE_LIMITED", "Too many platform writes", {
      details: { retryAfterMs },
    });
  if (!(await platformWritesEnabled(tx)))
    throw new DomainError("CONFLICT", "Platform writes are switched off");
}
