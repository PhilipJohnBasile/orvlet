// Fingerprints the exact task-tier source, desktop bundle and agent used by native acceptance.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const BUILD_SOURCE_PATHS = [
  "packages/desktop/src/main/desktopRuntimeEnv.ts",
  "packages/desktop/bundled-agents/darwin-arm64/orvlet/orvlet.cjs",
  "packages/desktop/bundled-agents/darwin-arm64/orvlet/.node-bundle-meta.json",
  "packages/shared/src/orvlet-protocol-v4/command.ts",
  "packages/shared/src/orvlet-protocol-v4/create-session-command.ts",
  "packages/shared/src/orvlet-protocol-v4/session-config.ts",
  "packages/ui/src/v4/ConversationComposer.tsx",
  "packages/ui/src/v4/conversationProjectionStore.ts",
  "packages/ui/src/settings/model-provider-section/ProviderRequestOptionsField.tsx",
  "packages/ui/src/v4/SessionPane.tsx",
  "packages/ui/src/v4/composer/V4ComposerFastModeToggle.tsx",
  "packages/ui/src/v4/composer/V4ComposerToolbar.tsx",
  "packages/ui/src/v4/composer/composerDraftStore.ts",
  "packages/ui/src/v4/composer/useDraftConfigControl.ts",
  "apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/commands/handlers/task-fast-mode.ts",
  "apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/commands/handlers/session-mgmt.ts",
  "apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/commands/handlers/model-config.ts",
  "apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/product-projection.ts",
  "apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/v4-bridge.ts",
  "apps/orvlet-cli/packages/core/src/runtime/fast-mode.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/events.ts",
  "apps/orvlet-cli/packages/contracts/src/interfaces/session-store.port.ts",
  "apps/orvlet-cli/packages/core/src/runtime/agent-runtime.ts",
  "apps/orvlet-cli/packages/core/src/runtime/types.ts",
  "apps/orvlet-cli/packages/core/src/runtime/resilience-methods.ts",
  "apps/orvlet-cli/packages/contracts/src/model/invocation-context.ts",
  "apps/orvlet-cli/packages/contracts/src/events/session.events.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/resilience-install.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/resume.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/runtime-model.ts",
  "apps/orvlet-cli/packages/adapters/src/model/model-execution.ts",
  "apps/orvlet-cli/packages/adapters/src/model/provider-request-options-fetch.ts",
  "apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts",
  "apps/orvlet-cli/packages/adapters/src/storage/session-store/repositories/session-entries.ts",
  "packages/provider/src/config/provider-request-options.ts",
];

const REVIEW_SOURCE_PATHS = [
  "specs/session-fast-mode.md",
  "apps/orvlet-cli/packages/bootstrap/test/v4-task-tier-promotion-retry.test.ts",
  "packages/ui/test/composerFastModeToggle.test.tsx",
  "packages/ui/test/conversationComposerTaskTier.test.tsx",
  "packages/ui/test/conversationProjectionTaskTier.test.ts",
  "packages/ui/test/taskSpeedTier.test.ts",
  "apps/orvlet-cli/packages/core/test/fast-mode.test.ts",
  "apps/orvlet-cli/packages/bootstrap/test/task-fast-mode-contract.test.ts",
  "apps/orvlet-cli/packages/bootstrap/test/v4-create-session-fast-mode-failure.test.ts",
  "apps/orvlet-cli/packages/bootstrap/test/v4-deferred-task-tier.test.ts",
  "apps/orvlet-cli/packages/bootstrap/test/v4-resumed-task-tier.test.ts",
  "apps/orvlet-cli/packages/adapters/test/session-task-tier-atomic.test.ts",
  "apps/orvlet-cli/packages/adapters/test/fast-mode-request-options.test.ts",
  "apps/orvlet-cli/packages/adapters/test/model-task-speed-tier.test.ts",
  "apps/orvlet-cli/packages/core/test/model-task-speed-tier.test.ts",
  "tests/fixtures/wave20-fast-mode-acceptance.mjs",
  "tests/fixtures/wave20-task-tier-helpers.mjs",
];

const BUILD_ASSET_PATHS = [
  "out/metadata/build-meta.json",
  "out/main/index.js",
  "out/renderer/index.html",
  "bundled-agents/darwin-arm64/orvlet/orvlet.cjs",
  "bundled-agents/darwin-arm64/orvlet/.node-bundle-meta.json",
];

async function assetHashes(directory, prefix = "") {
  const hashes = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const key = prefix + entry.name;
    if (entry.isDirectory()) Object.assign(hashes, await assetHashes(path, key + "/"));
    else if (entry.isFile()) hashes[key] = sha256(await readFile(path));
  }
  return hashes;
}
export async function verifyTaskTierBuild({ sourceRoot, desktopPath }) {
  const sourceHashes = {};
  const git = (args) => execFileSync("git", args, { cwd: sourceRoot, encoding: "utf8" }).trim();
  const metadata = JSON.parse(
    await readFile(join(desktopPath, "out/metadata/build-meta.json"), "utf8"),
  );
  assert.match(metadata.buildCommitId ?? "", /^[0-9a-f]{7,40}$/u, "build commit is recorded");
  const checkoutHead = git(["rev-parse", "HEAD"]);
  const buildCommit = git(["rev-parse", "--verify", `${metadata.buildCommitId}^{commit}`]);
  execFileSync("git", ["merge-base", "--is-ancestor", buildCommit, checkoutHead], {
    cwd: sourceRoot,
    stdio: "ignore",
  });
  const changedSinceBuild = git(["diff", "--name-only", buildCommit, "--", ...BUILD_SOURCE_PATHS]);
  assert.equal(
    changedSinceBuild,
    "",
    `Fast-mode build inputs differ from the supervised candidate: ${changedSinceBuild}`,
  );
  for (const path of [...BUILD_SOURCE_PATHS, ...REVIEW_SOURCE_PATHS]) {
    sourceHashes[path] = sha256(await readFile(join(sourceRoot, path)));
  }
  const buildAssetHashes = {};
  for (const path of BUILD_ASSET_PATHS) {
    buildAssetHashes[path] = sha256(await readFile(join(desktopPath, path)));
  }
  Object.assign(buildAssetHashes, await assetHashes(join(desktopPath, "out"), "out/"));
  assert.equal(
    buildAssetHashes["bundled-agents/darwin-arm64/orvlet/orvlet.cjs"],
    sourceHashes["packages/desktop/bundled-agents/darwin-arm64/orvlet/orvlet.cjs"],
    "the launched desktop candidate contains the fingerprinted fast-mode agent bundle",
  );
  assert.equal(
    buildAssetHashes["bundled-agents/darwin-arm64/orvlet/.node-bundle-meta.json"],
    sourceHashes["packages/desktop/bundled-agents/darwin-arm64/orvlet/.node-bundle-meta.json"],
    "the launched desktop candidate carries the matching agent bundle metadata",
  );
  assert.equal(
    metadata.appVersion,
    JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8")).version,
  );
  return {
    buildCommitId: metadata.buildCommitId,
    buildCommit,
    checkoutHead,
    appVersion: metadata.appVersion,
    buildTime: metadata.buildTime,
    sourceHashes,
    buildAssetHashes,
    buildAgentBundle:
      "The Electron development runtime resolves this exact darwin-arm64 bundled-agents/orvlet/orvlet.cjs payload.",
  };
}
