"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { orderLines, sameCurrency, subtotalMinor } from "@sf/lib/cart.ts";
import { displayPrice } from "@sf/lib/seo.ts";
import { useCart, useHydrated } from "@sf/lib/use-cart.ts";

import type { Order } from "@sf/lib/types.ts";
import type { SyntheticEvent } from "react";

type Step = "email" | "code" | "review";

const IDEM_KEY = "sf_checkout_idem";
const OFFLINE = "We couldn't reach the store. Check your connection and try again.";
const BUSY = "Too many tries. Wait a minute, then try again.";

/** One key per distinct order attempt: a retried tap or a reload resends the same key, an edited cart gets a new one. */
function idempotencyKey(fingerprint: string): string {
  try {
    const saved = JSON.parse(sessionStorage.getItem(IDEM_KEY) ?? "null") as {
      fp: string;
      key: string;
    } | null;
    if (saved?.fp === fingerprint) return saved.key;
    const key = crypto.randomUUID();
    sessionStorage.setItem(IDEM_KEY, JSON.stringify({ fp: fingerprint, key }));
    return key;
  } catch {
    return crypto.randomUUID();
  }
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`/api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** The API's own shopper-facing message (problem+json `detail`), else a fallback. */
async function detail(res: Response, fallback: string): Promise<string> {
  if (res.status === 429) return BUSY;
  try {
    const p = (await res.json()) as { detail?: unknown };
    return typeof p.detail === "string" && res.status < 500 ? p.detail : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Email → code → review → place. Three short chunks; the shopper always sees which one they are on and what comes
 * next. The session lives in an httpOnly cookie set by the route handler, so this component never holds a token.
 */
export function CheckoutFlow({
  currency,
  signedIn,
}: {
  readonly currency: string;
  readonly signedIn: boolean;
}) {
  const router = useRouter();
  const hydrated = useHydrated();
  const [all, update] = useCart();
  const cart = sameCurrency(all, currency);
  const [step, setStep] = useState<Step>(signedIn ? "review" : "email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [placed, setPlaced] = useState(false);
  // Set when the shopper's own action moves the step: focus then follows to the new step's first field.
  const moved = useRef(false);
  const go = (next: Step): void => {
    moved.current = true;
    setStep(next);
  };

  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    document.querySelector<HTMLElement>(".checkout form input, .checkout form textarea")?.focus();
  }, [step]);

  async function run(fn: () => Promise<void>): Promise<void> {
    // Buttons stay focusable while busy (aria-disabled), so a second tap lands here and is dropped.
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch {
      setError(OFFLINE);
    } finally {
      setBusy(false);
    }
  }

  const sendCode = (e?: SyntheticEvent): Promise<void> => {
    e?.preventDefault();
    return run(async () => {
      const res = await post("otp", { email: email.trim() });
      if (res.status !== 202) {
        setError(await detail(res, "Check the email address and try again."));
        return;
      }
      setCode("");
      go("code");
    });
  };

  const verify = (e: SyntheticEvent): Promise<void> => {
    e.preventDefault();
    return run(async () => {
      const res = await post("otp/verify", { email: email.trim(), code });
      if (res.status !== 204) {
        setError(await detail(res, "That code is wrong or has expired."));
        return;
      }
      go("review");
    });
  };

  const signOut = (): Promise<void> =>
    run(async () => {
      await post("signout", {});
      go("email");
    });

  const place = (e: SyntheticEvent): Promise<void> => {
    e.preventDefault();
    const body = {
      lines: orderLines(cart),
      ...(notes.trim() === "" ? {} : { notes: notes.trim() }),
    };
    const key = idempotencyKey(JSON.stringify(body));
    return run(async () => {
      const res = await post("orders", body, { "idempotency-key": key });
      if (res.status === 401) {
        go("email");
        setError("Your sign-in expired. Enter your email to get a new code.");
        return;
      }
      if (res.status !== 201) {
        // A refused order must not replay its refusal on the next try; 429 and 5xx keep the key (same attempt).
        if (res.status >= 400 && res.status < 500 && res.status !== 429)
          sessionStorage.removeItem(IDEM_KEY);
        setError(await detail(res, "We couldn't place the order. Try again."));
        return;
      }
      const order = (await res.json()) as Order;
      setPlaced(true);
      sessionStorage.removeItem(IDEM_KEY);
      update(() => []);
      router.push(`/o/${order.id}`);
    });
  };

  if (placed) return <p role="status">Order placed. Opening your order…</p>;
  if (!hydrated) return <div className="skeleton cart-skeleton" aria-busy="true" />;
  if (cart.length === 0)
    return (
      <div className="empty">
        <p>Your cart is empty.</p>
        <Link href="/" className="btn">
          Browse products
        </Link>
      </div>
    );

  const errorBox = error !== undefined && (
    <p id="checkout-error" className="form-error" role="alert">
      {error}
    </p>
  );

  const describe = (hint?: string): string | undefined =>
    [hint, error === undefined ? undefined : "checkout-error"].filter(Boolean).join(" ") ||
    undefined;

  return (
    <div className="checkout">
      <ol className="steps" aria-label="Checkout steps">
        <li aria-current={step === "email" || step === "code" ? "step" : undefined}>Sign in</li>
        <li aria-current={step === "review" ? "step" : undefined}>Review and place</li>
      </ol>

      {step === "email" && (
        <form className="form" onSubmit={(e) => void sendCode(e)}>
          <div className="field">
            <label htmlFor="email">Email</label>
            <input
              id="email"
              type="email"
              autoComplete="email"
              inputMode="email"
              required
              maxLength={254}
              aria-describedby={describe("email-hint")}
              aria-invalid={error !== undefined}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
              }}
            />
            <p id="email-hint" className="hint">
              We send a 6-digit code. No password needed.
            </p>
          </div>
          {errorBox}
          <button type="submit" className="btn btn-block" aria-disabled={busy}>
            {busy ? "Sending code…" : "Send code"}
          </button>
        </form>
      )}

      {step === "code" && (
        <form className="form" onSubmit={(e) => void verify(e)}>
          <div className="field">
            <label htmlFor="code">Code sent to {email.trim()}</label>
            <input
              id="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              required
              aria-describedby={describe("code-hint")}
              aria-invalid={error !== undefined}
              value={code}
              onChange={(e) => {
                setCode(e.target.value.replace(/\D/g, ""));
              }}
            />
            <p id="code-hint" className="hint">
              The code works for 10 minutes. Check spam if it isn&apos;t there.
            </p>
          </div>
          {errorBox}
          <button
            type="submit"
            className="btn btn-block"
            aria-disabled={busy}
            disabled={!busy && code.length !== 6}
          >
            {busy ? "Checking…" : "Sign in"}
          </button>
          <div className="form-alt">
            <button
              type="button"
              className="link-button"
              aria-disabled={busy}
              onClick={() => void sendCode()}
            >
              Send a new code
            </button>
            <button
              type="button"
              className="link-button"
              aria-disabled={busy}
              onClick={() => {
                if (busy) return;
                setError(undefined);
                go("email");
              }}
            >
              Use a different email
            </button>
          </div>
        </form>
      )}

      {step === "review" && (
        <form className="form" onSubmit={(e) => void place(e)}>
          <ul className="review-lines">
            {cart.map((l) => (
              <li key={l.variantId}>
                <span>
                  {l.qty} × {l.name}
                </span>
                <span className="cart-total">{displayPrice(l.priceMinor * l.qty, l.currency)}</span>
              </li>
            ))}
          </ul>
          <p className="cart-subtotal">
            <span>Subtotal</span>
            <span className="price">{displayPrice(subtotalMinor(cart, currency), currency)}</span>
          </p>
          <p className="muted">Prices are confirmed when you place the order. You pay at pickup.</p>
          <div className="field">
            <label htmlFor="notes">
              Note for the store <span className="muted">(optional)</span>
            </label>
            <textarea
              id="notes"
              maxLength={500}
              rows={3}
              aria-describedby={describe()}
              value={notes}
              onChange={(e) => {
                setNotes(e.target.value);
              }}
            />
          </div>
          {errorBox}
          <button type="submit" className="btn btn-block" aria-disabled={busy}>
            {busy ? "Placing order…" : "Place pickup order"}
          </button>
          <div className="form-alt">
            <Link href="/cart">Edit cart</Link>
            <button
              type="button"
              className="link-button"
              aria-disabled={busy}
              onClick={() => void signOut()}
            >
              Sign out
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
