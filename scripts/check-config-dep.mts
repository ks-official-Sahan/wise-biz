// Fails when a workspace package lists @wise-biz/config under `dependencies` (P0-03). The braces advisory ignore in
// pnpm-workspace.yaml holds only while that tooling package stays a devDependency, out of every shipped install.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const bad: string[] = [];
for (const group of ["apps", "modules", "packages", "services"]) {
  let names: string[];
  try {
    names = readdirSync(join(root, group));
  } catch {
    continue;
  }
  for (const name of names) {
    const file = join(root, group, name, "package.json");
    let pkg: { name?: string; dependencies?: Record<string, string> };
    try {
      pkg = JSON.parse(readFileSync(file, "utf8")) as typeof pkg;
    } catch {
      continue; // not a package folder
    }
    if (pkg.dependencies?.["@wise-biz/config"] !== undefined) bad.push(`${group}/${name}`);
  }
}
if (bad.length > 0) {
  console.error(
    `@wise-biz/config must be a devDependency (the braces GHSA ignore relies on it). Found under dependencies in:\n  ${bad.join("\n  ")}`,
  );
  process.exit(1);
}
