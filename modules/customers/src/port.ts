import type { KeyWrapper } from "./crypto/index.ts";
import type { TxHandle } from "@wise-biz/db";

/** What customers needs from outside, as structural types. The composition root wires them in (AGENTS.md rule 9). */
export interface CustomersRefsPort {
  /** The tenant's ISO 3166 country (picks the default phone calling code), or null when unknown. */
  tenantCountry(tx: TxHandle, tenantId: string): Promise<string | null>;
}

export interface CustomersDeps {
  /** Wraps per-tenant data keys. `envKeyWrapper(kek)` now, a KMS-backed wrapper later. */
  readonly keyWrapper: KeyWrapper;
  readonly refs: CustomersRefsPort;
}
