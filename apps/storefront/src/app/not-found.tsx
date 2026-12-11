import Link from "next/link";

export default function NotFound() {
  return (
    <div className="empty">
      <h1>Page not found</h1>
      <p className="muted">This product or page is not on our shelves.</p>
      <Link className="btn" href="/">
        Browse products
      </Link>
    </div>
  );
}
