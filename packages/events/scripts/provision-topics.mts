import { provisionTopics } from "../src/provision.ts";

const brokers = (process.env.KAFKA_BROKERS ?? "")
  .split(",")
  .map((b) => b.trim())
  .filter(Boolean);
if (brokers.length === 0) throw new Error("KAFKA_BROKERS is not set");
const replicas = process.env.KAFKA_REPLICATION_FACTOR;

const { KAFKA_TLS, KAFKA_SASL_MECHANISM, KAFKA_SASL_USERNAME, KAFKA_SASL_PASSWORD } = process.env;
const mechanism = KAFKA_SASL_MECHANISM as "plain" | "scram-sha-256" | "scram-sha-512" | undefined;
if (mechanism && (!KAFKA_SASL_USERNAME || !KAFKA_SASL_PASSWORD))
  throw new Error(
    "KAFKA_SASL_USERNAME and KAFKA_SASL_PASSWORD are required with KAFKA_SASL_MECHANISM",
  );

const report = await provisionTopics({
  brokers,
  ...(/^(true|1|yes|on|y)$/i.test(KAFKA_TLS ?? "") ? { ssl: true } : {}),
  ...(mechanism && KAFKA_SASL_USERNAME && KAFKA_SASL_PASSWORD
    ? { sasl: { mechanism, username: KAFKA_SASL_USERNAME, password: KAFKA_SASL_PASSWORD } }
    : {}),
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
