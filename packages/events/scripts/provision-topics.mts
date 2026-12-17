import { provisionTopics } from "../src/provision.ts";

const brokers = (process.env.KAFKA_BROKERS ?? "")
  .split(",")
  .map((b) => b.trim())
  .filter(Boolean);
if (brokers.length === 0) throw new Error("KAFKA_BROKERS is not set");
const replicas = process.env.KAFKA_REPLICATION_FACTOR;

const report = await provisionTopics({
  brokers,
  force: process.argv.includes("--force"),
  ...(replicas ? { replicas: Number(replicas) } : {}),
});
console.log(
  JSON.stringify(
    report.created.length + report.partitionsRaised.length + report.configAltered.length === 0
      ? { unchanged: report.unchanged.length }
      : report,
  ),
);
