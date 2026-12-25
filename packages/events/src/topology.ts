/** Topics as code. Source: the topics table in docs/architecture/events.md. Replication factor is deployment config, not topology. */
export type TopicSpec = Readonly<{
  name: string;
  partitions: number;
  cleanupPolicy: "delete" | "compact";
  /** Unset = broker default. */
  retentionMs?: number;
}>;

const DAY_MS = 86_400_000;

const BASE: readonly (readonly [string, number, number?])[] = [
  ["sales", 48, 30 * DAY_MS],
  ["inventory", 48, 30 * DAY_MS],
  ["catalog", 24],
  ["pricing", 12],
  ["customers", 24],
  ["loyalty", 24],
  ["payments", 24],
  ["orders", 24],
  ["devices", 12],
  ["tenancy", 6],
  ["billing", 6],
  ["audit", 12],
  ["theming", 6],
  ["support", 6],
  ["storefront.site", 6],
  ["reporting", 6],
  ["procurement", 6],
  ["tenancy.tenant", 6],
  ["devices.device", 12],
  ["audit.export", 6],
  ["identity", 6],
];

export const DLQ_PARTITIONS = 6;
export const dlqTopic = (topic: string): string => `${topic}.dlq`;

export const TOPOLOGY: readonly TopicSpec[] = Object.freeze(
  BASE.flatMap(([name, partitions, retentionMs]): TopicSpec[] => [
    {
      name,
      partitions,
      cleanupPolicy: "delete",
      ...(retentionMs === undefined ? {} : { retentionMs }),
    },
    { name: dlqTopic(name), partitions: DLQ_PARTITIONS, cleanupPolicy: "delete" },
  ]),
);
