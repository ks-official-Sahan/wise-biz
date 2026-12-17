import {
  Admin,
  ConfigResourceTypes,
  IncrementalAlterConfigOperationTypes,
} from "@platformatic/kafka";

import { TOPOLOGY } from "./topology.ts";

import type { KafkaSasl } from "./kafka.ts";
import type { TopicSpec } from "./topology.ts";

export type ProvisionOptions = Readonly<{
  brokers: readonly string[];
  topology?: readonly TopicSpec[];
  /** Replication factor for new topics. Unset = broker default. */
  replicas?: number;
  /** Allow cleanup.policy changes. Partitions can never be lowered (Kafka cannot shrink); see ProvisionRefusedError. */
  force?: boolean;
  clientId?: string;
  /** TLS to the brokers. */
  ssl?: boolean;
  /** SASL credentials (secret parameters: handed to the client, never logged). */
  sasl?: KafkaSasl;
}>;

export type ProvisionReport = Readonly<{
  created: string[];
  partitionsRaised: string[];
  configAltered: string[];
  unchanged: string[];
}>;

/** Thrown before any write when the plan contains a change that needs the flag (or is impossible). */
export class ProvisionRefusedError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`topic provisioning refused:\n${problems.join("\n")}`);
    this.name = "ProvisionRefusedError";
    this.problems = problems;
  }
}

const POLICY = "cleanup.policy";
const RETENTION = "retention.ms";

const topicConfigs = (t: TopicSpec): { name: string; value: string }[] => [
  { name: POLICY, value: t.cleanupPolicy },
  ...(t.retentionMs === undefined ? [] : [{ name: RETENTION, value: String(t.retentionMs) }]),
];

/**
 * Idempotent: create missing topics, raise partitions, align retention. Plans first, writes second, so a
 * refusal leaves the cluster untouched. Queries are batched: one listTopics, one metadata, one describeConfigs.
 */
export async function provisionTopics(opts: ProvisionOptions): Promise<ProvisionReport> {
  const topology = opts.topology ?? TOPOLOGY;
  const admin = new Admin({
    clientId: opts.clientId ?? "wise-biz-provision",
    bootstrapBrokers: [...opts.brokers],
    ...(opts.ssl === true && { tls: {} }),
    ...(opts.sasl !== undefined && {
      sasl: {
        mechanism: opts.sasl.mechanism.toUpperCase() as "PLAIN" | "SCRAM-SHA-256" | "SCRAM-SHA-512",
        username: opts.sasl.username,
        password: opts.sasl.password,
      },
    }),
  });
  try {
    const listed = new Set(await admin.listTopics());
    const existing = topology.filter((t) => listed.has(t.name));
    const missing = topology.filter((t) => !listed.has(t.name));

    const counts = new Map<string, number>();
    const configs = new Map<string, Map<string, string | null | undefined>>();
    if (existing.length > 0) {
      const names = existing.map((t) => t.name);
      const meta = await admin.metadata({ topics: names });
      for (const [name, m] of meta.topics) counts.set(name, m.partitionsCount);
      const described = await admin.describeConfigs({
        resources: names.map((resourceName) => ({
          resourceType: ConfigResourceTypes.TOPIC,
          resourceName,
          configurationKeys: [POLICY, RETENTION],
        })),
      });
      for (const d of described)
        configs.set(d.resourceName, new Map(d.configs.map((c) => [c.name, c.value])));
    }

    const problems: string[] = [];
    const raise: TopicSpec[] = [];
    const alter: { spec: TopicSpec; sets: { name: string; value: string }[] }[] = [];
    const unchanged: string[] = [];
    for (const t of existing) {
      const have = counts.get(t.name) ?? 0;
      const cfg = configs.get(t.name);
      let touched = false;
      if (have > t.partitions) {
        problems.push(
          `${t.name}: has ${String(have)} partitions, topology wants ${String(t.partitions)}. Kafka cannot lower partitions; delete and recreate the topic by hand (data loss).`,
        );
        touched = true;
      } else if (have < t.partitions) {
        raise.push(t);
        touched = true;
      }
      const sets: { name: string; value: string }[] = [];
      for (const c of topicConfigs(t)) {
        if (cfg?.get(c.name) === c.value) continue;
        if (c.name === POLICY && !opts.force) {
          problems.push(
            `${t.name}: ${POLICY} is "${cfg?.get(POLICY) ?? "unknown"}", topology wants "${c.value}". Pass force to change it.`,
          );
        } else sets.push(c);
      }
      if (sets.length > 0) alter.push({ spec: t, sets });
      if (!touched && sets.length === 0) unchanged.push(t.name);
    }
    if (problems.length > 0) throw new ProvisionRefusedError(problems);

    // createTopics takes one config set per call: group by config (2 groups today).
    const byConfig = new Map<string, TopicSpec[]>();
    for (const t of missing) {
      const k = JSON.stringify(topicConfigs(t));
      byConfig.set(k, [...(byConfig.get(k) ?? []), t]);
    }
    for (const group of byConfig.values())
      await admin.createTopics({
        topics: group.map((t) => ({ topic: t.name, partitions: t.partitions })),
        ...(opts.replicas === undefined ? {} : { replicas: opts.replicas }),
        configs: group[0] ? topicConfigs(group[0]) : [],
      });
    if (raise.length > 0)
      await admin.createPartitions({
        topics: raise.map((t) => ({ name: t.name, count: t.partitions })),
      });
    if (alter.length > 0)
      await admin.incrementalAlterConfigs({
        resources: alter.map(({ spec, sets }) => ({
          resourceType: ConfigResourceTypes.TOPIC,
          resourceName: spec.name,
          configs: sets.map((s) => ({
            name: s.name,
            configOperation: IncrementalAlterConfigOperationTypes.SET,
            value: s.value,
          })),
        })),
      });

    return {
      created: missing.map((t) => t.name),
      partitionsRaised: raise.map((t) => t.name),
      configAltered: alter.map((a) => a.spec.name),
      unchanged,
    };
  } finally {
    await admin.close();
  }
}
