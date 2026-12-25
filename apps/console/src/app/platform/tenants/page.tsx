import { redirect } from "next/navigation";

// A GET form: opening a tenant changes nothing, so it needs no server action.
export default async function TenantsPage({
  searchParams,
}: {
  searchParams: Promise<{ tenantId?: string | string[] }>;
}) {
  const { tenantId } = await searchParams;
  const id = typeof tenantId === "string" ? tenantId.trim() : "";
  if (id !== "") redirect(`/platform/tenants/${encodeURIComponent(id)}`);
  return (
    <section>
      <h1>Tenants</h1>
      <form method="get">
        <label>
          Tenant id
          <input name="tenantId" required />
        </label>
        <button type="submit">Open</button>
      </form>
    </section>
  );
}
