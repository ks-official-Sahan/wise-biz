/**
 * Hosted checkout page of the simulator (ADR 0032): what a shopper sees at `redirectUrl`. GET shows the amount and two
 * buttons; POST completes the payment, hands the signed webhook to `deliver` (the server's own webhook route), then
 * 303s to the payment's `returnUrl`, which the server set at create time. Not signed: a browser has no secret.
 * Plain HTML: no script, no style, own CSP. Dev/test only, like the rest of the simulator.
 */
import { format, money } from "@wise-biz/money";

import type { SignedWebhook, Simulator } from "./types.ts";

/** Posts the webhook to the payments webhook route; true when it was accepted (2xx). */
export type DeliverWebhook = (webhook: SignedWebhook) => Promise<boolean>;

const REF = /\/pay\/(sim_[A-Za-z0-9_-]{1,64})$/;

const esc = (s: string): string =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );

function amountText(minor: number, currency: string): string {
  try {
    return format(money(minor, currency), "en");
  } catch {
    // The simulator takes any 3-letter code; show raw minor units when the code is unknown.
    return `${String(minor)} ${currency} (minor units)`;
  }
}

function page(status: number, title: string, body: string, returnUrl?: string): Response {
  const formAction = returnUrl === undefined ? "'self'" : `'self' ${new URL(returnUrl).origin}`;
  const back =
    returnUrl === undefined ? "" : `<p><a href="${esc(returnUrl)}">Return to the shop</a></p>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Payment simulator</title></head><body><main><h1>${esc(title)}</h1>${body}${back}<p><small>Payment simulator. Test mode: no real money moves.</small></p></main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    },
  });
}

/** Handler for `GET|POST <base>/pay/:providerRef`. 404 unknown, 400 bad outcome, 409 not pending, 502 not delivered. */
export function simulatorHostedPage(
  sim: Simulator,
): (req: Request, deliver: DeliverWebhook) => Promise<Response> {
  return async (req, deliver) => {
    const ref = REF.exec(new URL(req.url).pathname)?.[1];
    const p = ref === undefined ? undefined : sim.payment(ref);
    if (ref === undefined || p === undefined)
      return page(404, "Payment not found", "<p>This payment link is not valid.</p>");
    const ret = p.returnUrl;
    const amount = esc(amountText(p.amountMinor, p.currency));

    if (req.method === "GET") {
      if (p.state !== "pending")
        return page(200, "Payment closed", `<p>This payment is ${p.state}.</p>`, ret);
      return page(
        200,
        `Pay ${amountText(p.amountMinor, p.currency)}`,
        `<p>Amount due: <strong>${amount}</strong></p><form method="post"><button type="submit" name="outcome" value="approve">Approve payment</button> <button type="submit" name="outcome" value="decline">Decline payment</button></form>`,
        ret,
      );
    }
    if (req.method !== "POST") return page(405, "Not allowed", "<p>Use the form.</p>", ret);

    const outcome = new URLSearchParams(await req.text()).get("outcome");
    if (outcome !== "approve" && outcome !== "decline")
      return page(400, "Choose an outcome", "<p>Approve or decline the payment.</p>", ret);
    // Shoppers only act on an open payment; a canceled one stays closed (late success is a test-only path).
    if (p.state !== "pending")
      return page(409, "Payment closed", `<p>This payment is already ${p.state}.</p>`, ret);

    const delivered = await deliver(await sim.complete(ref, outcome));
    if (!delivered)
      return page(
        502,
        "Shop not told yet",
        "<p>The gateway recorded your answer, but the shop has not confirmed it. Check your order before paying again.</p>",
        ret,
      );
    if (ret !== undefined) return new Response(null, { status: 303, headers: { location: ret } });
    return page(
      200,
      outcome === "approve" ? "Payment approved" : "Payment declined",
      `<p>${amount} ${outcome === "approve" ? "was paid" : "was not charged"}.</p>`,
    );
  };
}
