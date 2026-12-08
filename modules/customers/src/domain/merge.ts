import { compareHlc, parseHlc } from "@wise-biz/ids";

import type { HlcTimestamp } from "@wise-biz/ids";

export const MERGE_FIELDS = ["displayName", "groupId", "phone", "email", "note"] as const;
export type MergeField = (typeof MERGE_FIELDS)[number];

/**
 * Field-level last-writer-wins by HLC. `current` holds the serialized stamp of each field the row has seen. An incoming
 * stamp that is equal or older is ignored (so a replayed or stale offline edit never overwrites a newer one).
 */
export function mergeFields(
  current: Readonly<Partial<Record<string, string>>>,
  incoming: readonly MergeField[],
  stamp: HlcTimestamp,
): { apply: MergeField[]; ignored: MergeField[] } {
  const apply: MergeField[] = [];
  const ignored: MergeField[] = [];
  for (const f of incoming) {
    const have = current[f];
    (have === undefined || compareHlc(stamp, parseHlc(have)) > 0 ? apply : ignored).push(f);
  }
  return { apply, ignored };
}
