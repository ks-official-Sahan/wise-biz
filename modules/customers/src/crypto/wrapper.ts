import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Wraps data keys with a key-encryption key (KEK) that lives outside the database (env now, a KMS later). */
export interface KeyWrapper {
  readonly kekId: string;
  wrap(key: Uint8Array, aad: string): Uint8Array;
  unwrap(wrapped: Uint8Array, aad: string): Uint8Array;
}

const IV = 12;
const TAG = 16;

/** AES-256-GCM seal as `iv | ct | tag`. */
export function seal(key: Uint8Array, aad: string, plain: Uint8Array): Buffer {
  const iv = randomBytes(IV);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  return Buffer.concat([iv, c.update(plain), c.final(), c.getAuthTag()]);
}

/** Throws on a wrong key, wrong AAD or any modified byte. */
export function open(key: Uint8Array, aad: string, sealed: Uint8Array): Buffer {
  if (sealed.length < IV + TAG) throw new Error("ciphertext too short");
  const d = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, IV));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  return Buffer.concat([d.update(sealed.subarray(IV, sealed.length - TAG)), d.final()]);
}

export function envKeyWrapper(kek: Uint8Array): KeyWrapper {
  if (kek.length !== 32) throw new Error("KEK must be 32 bytes");
  const key = Buffer.from(kek);
  return {
    kekId: "env-v1",
    wrap: (k, aad) => seal(key, aad, k),
    unwrap: (w, aad) => open(key, aad, w),
  };
}
