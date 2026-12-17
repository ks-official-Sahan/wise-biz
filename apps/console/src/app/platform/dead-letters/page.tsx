import { revalidatePath } from "next/cache";
import Link from "next/link";

import { field, platformDeadLetters } from "@/lib/platform-api.ts";

interface Item {
  tenantId: string;
  id: string;
  consumer: string;
  type: string | null;
  error: string;
  attempts: number;
  failedAt: string;
  status: string;
  replayRequestedAt: string | null;
}

const FILTERS = ["tenantId", "consumer", "type", "status", "from", "to", "after"] as const;

async function act(form: FormData) {
  "use server";
  const kind = field(form, "kind") === "discard" ? "discard" : "replay";
  const [tenantId = "", id = ""] = field(form, "ref").split("/");
  const res = await platformDeadLetters(`/${kind}`, {
    method: "POST",
    body: { reason: field(form, "reason"), ids: [{ tenantId, id }] },
  });
  if (res.status !== 200)
    throw new Error(`Dead letter ${kind} refused: HTTP ${String(res.status)}`);
  revalidatePath("/platform/dead-letters");
}

export default async function DeadLettersPage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  const qs = new URLSearchParams();
  for (const k of FILTERS) if (sp[k] !== undefined && sp[k] !== "") qs.set(k, sp[k]);
  const { status, json } = await platformDeadLetters(qs.size === 0 ? "" : `?${qs.toString()}`);
  if (status !== 200) throw new Error(`Dead letters failed: HTTP ${String(status)}`);
  const { items, nextCursor } = json as { items: Item[]; nextCursor: string | null };
  const next = new URLSearchParams(qs);
  if (nextCursor !== null) next.set("after", nextCursor);
  return (
    <section>
      <h1>Dead letters</h1>
      <form method="get">
        {FILTERS.filter((k) => k !== "after").map((k) => (
          <label key={k}>
            {k} <input name={k} defaultValue={sp[k] ?? ""} />
          </label>
        ))}
        <button type="submit">Filter</button>
      </form>
      <table>
        <thead>
          <tr>
            <th>Failed</th>
            <th>Tenant</th>
            <th>Consumer</th>
            <th>Type</th>
            <th>Attempts</th>
            <th>Status</th>
            <th>Error</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {items.map((d) => (
            <tr key={`${d.tenantId}/${d.id}`}>
              <td>{d.failedAt}</td>
              <td>{d.tenantId}</td>
              <td>{d.consumer}</td>
              <td>{d.type ?? "unknown"}</td>
              <td>{d.attempts}</td>
              <td>{d.replayRequestedAt === null ? d.status : "replay requested"}</td>
              <td>{d.error}</td>
              <td>
                <Link href={`/platform/dead-letters/${d.tenantId}/${d.id}`}>Open</Link>
                {d.status === "open" ? (
                  <form action={act}>
                    <input type="hidden" name="ref" value={`${d.tenantId}/${d.id}`} />
                    <input
                      name="reason"
                      required
                      maxLength={500}
                      placeholder="Reason"
                      aria-label="Reason"
                    />
                    <button
                      type="submit"
                      name="kind"
                      value="replay"
                      disabled={d.replayRequestedAt !== null}
                    >
                      Replay
                    </button>
                    <button type="submit" name="kind" value="discard">
                      Discard
                    </button>
                  </form>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {nextCursor === null ? null : (
        <Link href={`/platform/dead-letters?${next.toString()}`}>Older</Link>
      )}
    </section>
  );
}
