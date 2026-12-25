// Agent bundle staging: take apps/orvlet-cli/packages/cli/dist/orvlet.cjs and place it in
// bundled-agents/<Platform>/orvlet, and write meta.
//
// dev and packaging **must** be carried out with the same provisions.
// The packaging chain (prepare-agent-node-bundle.mjs) is not the only one; the dev chain
// (scripts/build-desktop-agent-cli.mjs) too; and the unpackaged dev agent binary
// desktopRuntimeEnv.ts's resolveBundledOrvletAgentBinaryPath() is the **only** place for resolution and candidate selection.
// bundled-agents/ has no cli/dist/. So anything left behind by the last dev packaging —
// The test is 3 days old; any change on the agent CLI side silently fails to take effect in dev, and code review would catch "the change does not take effect".
// The error is "the code doesn't work"; both sides share this part, so the dev bundle and the packaged one must not drift apart.
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export const AGENT_BUNDLE_SOURCE_RELATIVE = "apps/orvlet-cli/packages/cli/dist/orvlet.cjs";

export function resolveAgentBundlePaths({ repoRoot, platformKey }) {
  const orvletDir = resolve(repoRoot, "packages", "desktop", "bundled-agents", platformKey, "orvlet");
  return {
    cliBundlePath: resolve(repoRoot, AGENT_BUNDLE_SOURCE_RELATIVE),
    orvletDir,
    stagedBundlePath: resolve(orvletDir, "orvlet.cjs"),
    stagedMetaPath: resolve(orvletDir, ".node-bundle-meta.json"),
  };
}

/**
 * Clean-rebuild the orvlet agent directory before copying. The emptying is intentional: electron-builder copies the entire directory
 * bundled-agents/<Platform>/orvlet → resources/orvlet; otherwise binaries left over from the last local worktree build
 * (orvlet-agent / orvlet-acp and the old meta) would be included in the package, CI clean detection would not catch them, and local builds would be affected.
 */
export function stageAgentBundle({ repoRoot, platformKey, log = console.log }) {
  const { cliBundlePath, orvletDir, stagedBundlePath, stagedMetaPath } = resolveAgentBundlePaths({
    repoRoot,
    platformKey,
  });
  if (!existsSync(cliBundlePath)) {
    throw new Error(`[stage:agent-bundle] agent bundle The source product does not exist: ${cliBundlePath}`);
  }
  rmSync(orvletDir, { recursive: true, force: true });
  mkdirSync(orvletDir, { recursive: true });
  copyFileSync(cliBundlePath, stagedBundlePath);
  const meta = {
    runtime: "electron-node",
    entry: "orvlet.cjs",
    platform: platformKey,
    source: AGENT_BUNDLE_SOURCE_RELATIVE,
  };
  writeFileSync(stagedMetaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  log(`[stage:agent-bundle] staged ${stagedBundlePath}`);
  return { stagedBundlePath, stagedMetaPath };
}
