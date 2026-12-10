import Link from "next/link";

import s from "./not-found.module.css";

export default function NotFound() {
  return (
    <main className={s.page}>
      <div className={s.stack}>
        <p className="muted">404</p>
        <h1>This page does not exist</h1>
        <p>It may have moved, or you may not have access to it.</p>
        <Link href="/">Go to the console home</Link>
      </div>
    </main>
  );
}
