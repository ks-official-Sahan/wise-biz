import { connection } from "next/server";

import { storeMcpUrl } from "@/lib/mcp.ts";

import { McpSettings } from "./view.tsx";

export default async function McpSettingsPage() {
  // Read at request time, so one build serves any deployment.
  await connection();
  return <McpSettings serverUrl={storeMcpUrl(process.env)} />;
}
