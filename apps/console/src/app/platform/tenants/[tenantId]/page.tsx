import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";

import { field, platformBilling } from "@/lib/platform-api.ts";

interface View {
  planCode: string;
  status: string;
  trialEndsAt: string | null;
  grants: {
    id: string;
    key: string;
    source: string;
    reason: string;
    startsAt: string;
    endsAt: string | null;
  }[];
}

async function run(tenantId: string, path: string, body: Record<string, unknown>) {
  const res = await platformBilling(path, { method: "POST", body: { tenantId, ...body } });
  if (res.status >= 300) throw new Error(`Refused: HTTP ${String(res.status)}`);
  revalidatePath(`/platform/tenants/${tenantId}`);
}

async function extendTrial(form: FormData) {
  "use server";
  await run(field(form, "tenantId"), "/trial/extend", {
    days: Number(field(form, "days")),
    reason: field(form, "reason"),
  });
}
async function createGrant(form: FormData) {
  "use server";
  const endsAt = field(form, "endsAt");
  await run(field(form, "tenantId"), "/grants", {
    key: field(form, "key"),
    source: field(form, "source"),
    reason: field(form, "reason"),
    ...(endsAt === "" ? {} : { endsAt: new Date(endsAt).toISOString() }),
  });
}
async function endGrant(form: FormData) {
  "use server";
  await run(field(form, "tenantId"), "/grants/end", {
    grantId: field(form, "grantId"),
    reason: field(form, "reason"),
  });
}

export default async function TenantPage({
  params,
}: {
  readonly params: Promise<{ tenantId: string }>;
}) {
  const { tenantId } = await params;
  const { status, json } = await platformBilling(`/tenants/${encodeURIComponent(tenantId)}`);
  if (status === 404) notFound();
  if (status !== 200) throw new Error(`Tenant billing failed: HTTP ${String(status)}`);
  const v = json as View;
  return (
    <section>
      <h1>Tenant {tenantId}</h1>
      <p>
        Plan {v.planCode}, {v.status}
        {v.trialEndsAt === null ? "" : `, trial ends ${v.trialEndsAt}`}
      </p>
      {v.status === "trialing" && (
        <form action={extendTrial}>
          <h2>Extend trial (30 days in total at most)</h2>
          <input type="hidden" name="tenantId" value={tenantId} />
          <input name="days" type="number" min={1} max={30} required aria-label="Days" />
          <input name="reason" required maxLength={200} aria-label="Reason" />
          <button type="submit">Extend</button>
        </form>
      )}
      <h2>Grants</h2>
      <ul>
        {v.grants.map((g) => (
          <li key={g.id}>
            {g.key} ({g.source}) {g.startsAt} to {g.endsAt ?? "open"}: {g.reason}
            <form action={endGrant}>
              <input type="hidden" name="tenantId" value={tenantId} />
              <input type="hidden" name="grantId" value={g.id} />
              <input name="reason" required maxLength={200} aria-label="Reason" />
              <button type="submit">End now</button>
            </form>
          </li>
        ))}
      </ul>
      <form action={createGrant}>
        <h2>New grant</h2>
        <input type="hidden" name="tenantId" value={tenantId} />
        <input name="key" required aria-label="Feature key" />
        <select name="source" aria-label="Source">
          <option value="manual">manual</option>
          <option value="promo">promo</option>
        </select>
        <input name="endsAt" type="datetime-local" aria-label="Ends at (optional)" />
        <input name="reason" required maxLength={200} aria-label="Reason" />
        <button type="submit">Grant</button>
      </form>
    </section>
  );
}
