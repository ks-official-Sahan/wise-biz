# 0045. Kafka native binary in service images

Status: Accepted
Date: 2026-12-18

## Context
ADR 0043 notes the runtime image impact of `@confluentinc/kafka-javascript`: it needs a prebuilt librdkafka binding. `infra/docker/service.Dockerfile` installs production dependencies with `--ignore-scripts`, so the binding was never fetched and the relay and workers could not start on `EVENT_BUS=kafka` (#38).

## Decision
Keep `--ignore-scripts` for every dependency. After the install, the `deps` stage runs `pnpm rebuild @confluentinc/kafka-javascript` (only when that package was installed for the app) and fails the build if no `.node` file results. The package's install script downloads a prebuilt binary from its GitHub release (MIT), so this one step needs network. The `run` stage copies the result; it has no toolchain and no download at start-up.

## Consequences
- Image builds for apps that depend on `@wise-biz/events` (workers, api) need outbound HTTPS to GitHub once per dependency change. The pnpm layers stay cached.
- If the release asset is unavailable, the build fails loudly instead of the service failing at boot.
- No other install script runs. `allowBuilds` in `pnpm-workspace.yaml` already lists the package.
- Not proven in a local image build here (the local Docker 19.03 cannot run `node:24`); the same `pnpm rebuild` was run on the host after deleting the package's `build/` directory and restored the binding. CI's image build is the check.
