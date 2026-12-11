"use client";

import Link from "next/link";

import { IgnoreView } from "@sf/components/ignore-view.tsx";

/** Any thrown render (API down, bad response) lands here instead of a blank 500. */
export default function ErrorPage({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="empty" role="alert">
      <IgnoreView />
      <h1>Something went wrong</h1>
      <p className="muted">We could not load this page. Try again in a moment.</p>
      <button type="button" className="btn" onClick={reset}>
        Try again
      </button>
      <Link className="link-button" href="/">
        Go to the home page
      </Link>
    </div>
  );
}
