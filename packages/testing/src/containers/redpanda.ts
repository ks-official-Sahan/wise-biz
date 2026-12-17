import { RedpandaContainer } from "@testcontainers/redpanda";

/** Same tag as infra/docker/compose.yaml. */
export const REDPANDA_IMAGE = "redpandadata/redpanda:v26.2.5";

export interface RedpandaHarness {
  /** host:port of the Kafka listener. */
  brokers: string;
  stop(): Promise<void>;
}

export async function startRedpanda(): Promise<RedpandaHarness> {
  const builder = new RedpandaContainer(REDPANDA_IMAGE).withStartupTimeout(300_000);
  if (process.env.WB_TESTCONTAINERS_PRIVILEGED === "1") builder.withPrivilegedMode();
  const container = await builder.start();
  return {
    brokers: container.getBootstrapServers(),
    stop: async () => {
      await container.stop();
    },
  };
}
