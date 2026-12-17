import { redirect } from "next/navigation";

import { field } from "@/lib/platform-api.ts";

function open(form: FormData) {
  "use server";
  redirect(`/platform/tenants/${encodeURIComponent(field(form, "tenantId").trim())}`);
}

export default function TenantsPage() {
  return (
    <section>
      <h1>Tenants</h1>
      <form action={open}>
        <label>
          Tenant id
          <input name="tenantId" required />
        </label>
        <button type="submit">Open</button>
      </form>
    </section>
  );
}
