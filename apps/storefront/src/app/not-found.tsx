import Link from "next/link";

import { IgnoreView } from "@sf/components/ignore-view.tsx";

export default function NotFound() {
  return (
    <div className="empty">
      <IgnoreView />
      <h1>Page not found</h1>
      <p className="muted">This product or page is not on our shelves.</p>
      <Link className="btn" href="/">
        Browse products
      </Link>
    </div>
  );
}
