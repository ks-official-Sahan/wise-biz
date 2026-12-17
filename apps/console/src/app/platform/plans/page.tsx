import { revalidatePath } from "next/cache";

import { field, platformBilling } from "@/lib/platform-api.ts";

interface Plan {
  code: string;
  name: string;
  features: { key: string; enabled: boolean; limit?: number; unlimited?: boolean }[];
  prices: { currency: string; amountMinor: number }[];
}

async function savePlan(form: FormData) {
  "use server";
  const code = field(form, "code");
  const res = await platformBilling(`/plans/${encodeURIComponent(code)}`, {
    method: "PUT",
    body: {
      reason: field(form, "reason"),
      features: JSON.parse(field(form, "features")) as unknown,
      prices: JSON.parse(field(form, "prices")) as unknown,
    },
  });
  if (res.status !== 200) throw new Error(`Plan edit refused: HTTP ${String(res.status)}`);
  revalidatePath("/platform/plans");
}

export default async function PlansPage() {
  const { status, json } = await platformBilling("/plans");
  if (status !== 200) throw new Error(`Plans failed: HTTP ${String(status)}`);
  const plans = (json as { items: Plan[] }).items;
  return (
    <section>
      <h1>Plans</h1>
      <p>
        Edits apply at once to every tenant on the plan. Prices are minor units per month (LKR,
        USD).
      </p>
      {plans.map((p) => (
        <form key={p.code} action={savePlan}>
          <h2>
            {p.name} ({p.code})
          </h2>
          <input type="hidden" name="code" value={p.code} />
          <label>
            Features (JSON)
            <textarea name="features" rows={8} defaultValue={JSON.stringify(p.features, null, 2)} />
          </label>
          <label>
            Prices (JSON)
            <textarea name="prices" rows={3} defaultValue={JSON.stringify(p.prices, null, 2)} />
          </label>
          <label>
            Reason
            <input name="reason" required maxLength={200} />
          </label>
          <button type="submit">Save plan</button>
        </form>
      ))}
    </section>
  );
}
