import type { Availability } from "@sf/lib/types.ts";

const TAGS: Record<Availability, { label: string; className: string }> = {
  in: { label: "In stock", className: "tag" },
  low: { label: "Low stock", className: "tag tag-promo" },
  out: { label: "Out of stock", className: "tag tag-clear" },
};

/** Notched shelf tag. Text carries the meaning; color only reinforces it. */
export function AvailabilityTag({ value }: { readonly value: Availability | null }) {
  if (value === null) return null;
  const tag = TAGS[value];
  return <span className={tag.className}>{tag.label}</span>;
}
