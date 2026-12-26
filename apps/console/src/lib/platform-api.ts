import { randomUUID } from "node:crypto";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { platformApiOrigin } from "./platform.ts";

/** Asks the API whether the caller is platform staff. */
export const platformSession = () => platformCall("/v1/platform/session", {});

/** Server-side call to /v1/platform/<area>/*, forwarding the staff caller's cookie. The API decides who may. */
export const platformBilling = (path: string, init: { method?: string; body?: unknown } = {}) =>
  platformCall(`/v1/platform/billing${path}`, init);

/** Same, for /v1/platform/dead-letters/*. */
export const platformDeadLetters = (path: string, init: { method?: string; body?: unknown } = {}) =>
  platformCall(`/v1/platform/dead-letters${path}`, init);

async function platformCall(
  url: string,
  init: { method?: string; body?: unknown },
): Promise<{ status: number; json: unknown }> {
  const origin = platformApiOrigin(process.env);
  if (origin === undefined) throw new Error("API_ORIGIN is not set for the console.");
  const method = init.method ?? "GET";
  const res = await fetch(new URL(url, origin), {
    method,
    cache: "no-store",
    headers: {
      accept: "application/json",
      cookie: (await headers()).get("cookie") ?? "",
      ...(method === "GET"
        ? {}
        : { "content-type": "application/json", "idempotency-key": randomUUID() }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const json: unknown = await res.json().catch(() => null);
  // The sign-in can age out between two clicks, so every call handles it, not only the layout's.
  if (res.status === 401 && (json as { code?: unknown } | null)?.code === "PASSKEY_REQUIRED")
    redirect("/connect/platform/passkey?next=/platform");
  return { status: res.status, json };
}

/** A string form field ("" when absent or a file). */
export function field(form: FormData, name: string): string {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
}
