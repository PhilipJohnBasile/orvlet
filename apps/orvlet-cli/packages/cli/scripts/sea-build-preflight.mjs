import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { readNodeNotices } from "../../../../../scripts/third-party-notices.mjs";

// The standalone CLI's exact SEA base runtime (specs/cli-self-update.md, "Test builds"). It is
// separate from engines.node so the standalone CLI can declare its minimum supported runtime.
export const readPinnedCliNodeVersion = async (repositoryRoot) => {
  const manifest = JSON.parse(
    await readFile(resolve(repositoryRoot, "apps/orvlet-cli/package.json"), "utf8"),
  );
  const pinned = manifest.orvlet?.seaNodeVersion;
  if (typeof pinned !== "string" || !/^\d+\.\d+\.\d+$/u.test(pinned)) {
    throw new Error("apps/orvlet-cli/package.json must pin one exact orvlet.seaNodeVersion.");
  }
  return pinned;
};

// Runs before any SEA asset is staged, so a build under an unrecorded Node stops at once with the
// fix named, instead of after minutes of staging. Never invents provenance.
export const assertSeaNodeProvenance = async ({ nodeVersion, repositoryRoot }) => {
  try {
    await readNodeNotices(nodeVersion, repositoryRoot);
  } catch (error) {
    const pinned = await readPinnedCliNodeVersion(repositoryRoot).catch(() => undefined);
    const fix = pinned
      ? `Build the SEA under the CLI's pinned Node ${pinned} (apps/orvlet-cli/package.json orvlet.seaNodeVersion).`
      : "Build the SEA under the CLI's pinned Node (apps/orvlet-cli/package.json orvlet.seaNodeVersion).";
    throw new Error(
      `Node ${nodeVersion.replace(/^v/u, "")} has no license provenance in third-party/runtime/sources.json, so its notices cannot ship in a SEA binary. ${fix}`,
      { cause: error },
    );
  }
};

// Names the command that really emits this package's dist: its own build script, or, for a root
// package without one (e.g. @orvlet/shared, emitted by the root `tsc -b` project build), `tsc -b`.
const checkoutRoot = resolve(import.meta.dirname, "../../../../..");

export const missingWorkspaceDistMessage = async ({
  packageName,
  directory,
  repositoryRoot = checkoutRoot,
}) => {
  let hasBuildScript = false;
  try {
    const manifest = JSON.parse(await readFile(resolve(directory, "package.json"), "utf8"));
    hasBuildScript = typeof manifest.scripts?.build === "string";
  } catch {
    // assertPackageDirectory reports a missing package.json.
  }
  const relativeDirectory = relative(repositoryRoot, directory).split(sep).join("/");
  const command = hasBuildScript
    ? `pnpm --filter ${packageName} build`
    : `pnpm exec tsc -b ${relativeDirectory}`;
  return `Missing ${packageName} dist files. Run \`${command}\` before \`pnpm sea\`.`;
};
