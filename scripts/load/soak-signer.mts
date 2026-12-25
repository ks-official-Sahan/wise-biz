/**
 * The Kafka soak load signer (docs/runbooks/kafka-soak.md part 2). Staging only.
 *
 *   SENTRY_ENVIRONMENT=staging node scripts/load/soak-signer.mts --keys <file> [--port 9099] [--host 127.0.0.1]
 *
 * Chain heads are kept in `<keys>.state/`, so a restart continues where it stopped. Run one signer per keys file.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { assertStaging, createSigner, createSignerServer } from "./soak-signer-core.mts";

import type { SoakKeys } from "./soak-signer-core.mts";

function main(): void {
  assertStaging(process.env);
  const { values } = parseArgs({
    options: {
      keys: { type: "string" },
      port: { type: "string", default: "9099" },
      host: { type: "string", default: "127.0.0.1" },
    },
  });
  if (values.keys === undefined) throw new Error("--keys <file> is required");
  const keys = JSON.parse(readFileSync(values.keys, "utf8")) as SoakKeys;
  const server = createSignerServer(process.env, createSigner(keys, `${values.keys}.state`));
  server.listen(Number(values.port), values.host, () => {
    process.stdout.write(
      `soak signer: ${String(keys.devices.length)} devices on ${values.host}:${values.port}\n`,
    );
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`soak-signer failed: ${err instanceof Error ? err.message : "error"}\n`);
    process.exitCode = 1;
  }
}
