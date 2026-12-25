import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveReleaseIdentity } from "../../scripts/release-version.mjs";

/**
 * The version a server bundle reports to the desktop. The desktop compares it with its own release
 * identity (`orvletReleaseVersion` when the root manifest declares one) and redeploys on mismatch, so
 * the bundle must carry the same identity, never the bare three-part package version.
 */
export function resolveServerBundleVersion(
  rootPackageJsonPath = resolve(import.meta.dirname, "../../package.json"),
): string {
  return resolveReleaseIdentity(JSON.parse(readFileSync(rootPackageJsonPath, "utf-8"))).appVersion;
}
