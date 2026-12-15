export interface UsageItem {
  key: string;
  used: number;
  limit: number | null;
}

export const USAGE_LABEL: Record<string, string> = {
  "sales.max_per_month": "Sales this month",
  "terminal_days.max_per_month": "Terminal-days this month",
};

export interface UsageBar {
  label: string;
  text: string;
  /** 0-100, null when the plan has no cap (unlimited or pay-as-you-go): no bar, just the count. */
  percent: number | null;
  tone: "accent" | "warning";
}

/** Bar view of one counter. Warning from 80%; the bar never exceeds 100. */
export function usageBar(item: UsageItem): UsageBar {
  const label = USAGE_LABEL[item.key] ?? item.key;
  if (item.limit === null) {
    return { label, text: `${item.used.toLocaleString("en")} used`, percent: null, tone: "accent" };
  }
  const percent =
    item.limit === 0 ? 100 : Math.min(100, Math.floor((item.used / item.limit) * 100));
  return {
    label,
    text: `${item.used.toLocaleString("en")} of ${item.limit.toLocaleString("en")}`,
    percent,
    tone: percent >= 80 ? "warning" : "accent",
  };
}
