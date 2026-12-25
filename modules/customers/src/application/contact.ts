import { maskEmail, maskPhone } from "../domain/mask.ts";

import { findByContact } from "./customers.ts";

import type { FieldCrypto } from "../crypto/index.ts";
import type { CustomersDeps } from "../port.ts";
import type { LookupSchema } from "../schemas.ts";
import type { TxHandle } from "@wise-biz/db";
import type { z } from "zod";

/**
 * A customer's name and contact details by phone or email, masked here unless `revealPii`, so clear values never
 * leave the module for a caller without the permission. Null when nobody matches.
 * Indexes: customers_phone_uq / customers_email_uq, then the PK.
 */
export async function lookupContact(
  tx: TxHandle,
  tenantId: string,
  b: z.output<typeof LookupSchema>,
  revealPii: boolean,
  ports: CustomersDeps,
  crypto: FieldCrypto,
) {
  const hit = await findByContact(tx, tenantId, b, ports, crypto);
  if (hit === undefined) return null;
  const r = await tx.query<{ phone_enc: Buffer | null; email_enc: Buffer | null }>(
    "select phone_enc, email_enc from customers.customers where tenant_id = $1 and id = $2",
    [tenantId, hit.id],
  );
  const read = async (field: "phone" | "email", mask: (v: string) => string) => {
    const blob = r.rows[0]?.[`${field}_enc`];
    if (!blob) return null;
    const clear = await crypto.decrypt(tenantId, hit.id, field, blob);
    return revealPii ? clear : mask(clear);
  };
  const [phone, email] = await Promise.all([read("phone", maskPhone), read("email", maskEmail)]);
  return { id: hit.id, displayName: hit.display_name, phone, email, masked: !revealPii };
}
