"use client";

import { useRef, useState } from "react";

import { newId } from "./pricing.ts";
import { actionErrorText } from "./procurement.ts";

/**
 * One inline mutation: a second press while the first is in flight does nothing, and a failure keeps its plain-words
 * message for the screen to show. By default each submit gets a fresh UUIDv7. With `keyed`, the key follows the
 * request (JSON of `arg`) until a success: a retry of the same request replays, a changed request is a new one.
 */
export function useCommand<A>(
  run: (arg: A, key: string) => Promise<unknown>,
  onDone?: () => void,
  options: { readonly keyed?: boolean } = {},
) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const attempt = useRef<{ readonly sig: string; readonly key: string } | null>(null);
  async function submit(arg: A): Promise<void> {
    if (inFlight.current) return;
    let key = newId();
    if (options.keyed) {
      const sig = JSON.stringify(arg);
      if (attempt.current?.sig !== sig) attempt.current = { sig, key };
      key = attempt.current.key;
    }
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await run(arg, key);
      attempt.current = null;
      onDone?.();
    } catch (err) {
      setError(actionErrorText(err, "Could not do this. Try again."));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return {
    busy,
    error,
    submit,
    clearError: () => {
      setError(null);
    },
  };
}
