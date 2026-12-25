// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// Build scripts resolve the shared package's public entrypoint in its own namespace.
const sharedRequire = createRequire(new URL("../packages/shared/package.json", import.meta.url));
const { parseCalendarReleaseVersion } = await import(
  pathToFileURL(sharedRequire.resolve("@orvlet/shared/release-version")).href
);
export { parseCalendarReleaseVersion };

/** One public release identity with package and Apple bundle projections. */
export function resolveReleaseIdentity(manifest) {
  const packageVersion = manifest.version;
  if (typeof packageVersion !== "string" || !packageVersion.trim()) {
    throw new Error("Root package.json must define a non-empty string version.");
  }
  const appVersion = manifest.orvletReleaseVersion;
  // Historical manifests and test fixtures keep their original semver identity.
  if (appVersion === undefined) {
    return { appVersion: packageVersion, packageVersion, bundleShortVersion: packageVersion };
  }
  const calendar = typeof appVersion === "string" ? parseCalendarReleaseVersion(appVersion) : null;
  if (!calendar) throw new Error("Release version must be a valid year.month.day.dailyBuild without leading zeroes.");
  const { bundleShortVersion, buildVersion } = calendar;
  if (packageVersion !== bundleShortVersion) {
    throw new Error("Root package version must match the release's three-part date.");
  }
  return { appVersion, packageVersion, bundleShortVersion, buildVersion };
}
