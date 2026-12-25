import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { DEVICE_EVENTS } from "./events.ts";
import { mountRoutes } from "./http.ts";

import type { DevicesHttpOptions } from "./http.ts";
import type { WbModule } from "@wise-biz/module-kit";

export { deviceAuth, ENROLL_PATH } from "./device-auth.ts";
export type { DeviceAuthDeps } from "./device-auth.ts";
export {
  devicePublicKey,
  quarantineDevice,
  suspendExcessDevices,
  updateDeviceCommand,
} from "./application/devices.ts";
export type { BranchExists, QuarantineInput, SuspendExcessInput } from "./application/devices.ts";
export { createDowngradeConsumer } from "./downgrade-consumer.ts";
export { DeviceHeartbeatMissedV1, DeviceQuarantinedV1 } from "./events.ts";
export { pruneHeartbeats, runMissedHeartbeats } from "./jobs.ts";
export type { DeviceJobDeps } from "./jobs.ts";
export type { IsActiveMember, PinDeps } from "./application/pins.ts";
export type { DevicesHttpOptions } from "./http.ts";
export type { DeviceDto } from "./schemas.ts";

export const DEVICE_PERMISSIONS = definePermissions("devices", ["read", "manage", "pin", "unlock"]);

/** Terminals: enrollment by one-time code, signed requests (kernel middleware), status, heartbeats. */
export function createDevicesModule(opts: DevicesHttpOptions): WbModule {
  return defineModule({
    name: "devices",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: DEVICE_PERMISSIONS,
    events: [...DEVICE_EVENTS],
    routes: (app, deps) => {
      mountRoutes(app, deps, opts);
    },
  });
}
