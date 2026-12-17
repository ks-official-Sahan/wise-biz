import { notFound } from "next/navigation";

import { platformDeadLetters } from "@/lib/platform-api.ts";

export default async function DeadLetterPage({
  params,
}: {
  readonly params: Promise<{ tenantId: string; id: string }>;
}) {
  const { tenantId, id } = await params;
  const { status, json } = await platformDeadLetters(
    `/${encodeURIComponent(tenantId)}/${encodeURIComponent(id)}`,
  );
  if (status === 404) notFound();
  if (status !== 200) throw new Error(`Dead letter failed: HTTP ${String(status)}`);
  const d = json as Record<string, unknown>;
  // Viewing the payload is audited server-side; React escapes it, so stored text cannot inject markup.
  return (
    <section>
      <h1>Dead letter</h1>
      <p>
        {String(d.consumer)} / {String(d.type)} / {String(d.status)}
      </p>
      <p>{String(d.error)}</p>
      <pre>{JSON.stringify(d.payload, null, 2)}</pre>
    </section>
  );
}
