// Run with: pnpm exec tsx --test tests/remote-asset-orvlet-dedup.test.ts
// specs/first-release-cleanup-row1618.md: remote-assets stages one platform-independent `orvlet/`
// bundle shared across remote manifests, while keeping backward compatibility with legacy
// `orvlet/<platformArch>/` releases.
import assert from "node:assert/strict";
import test from "node:test";
import { parseRemoteAssetManifest } from "../packages/server/src/remote/remoteAssetManifest.ts";
import { buildRemoteAgentOfficialPluginSourceRelativePath } from "../packages/server/src/remote/orvletAgentOfficialPluginAssets.ts";

const SHA = "a".repeat(64);

test("parseRemoteAssetManifest accepts deduplicated mount 'orvlet' and legacy 'orvlet/<platformArch>'", () => {
  const sharedManifest = parseRemoteAssetManifest(
    JSON.stringify({
      schemaVersion: 1,
      appVersion: "2026.11.20.1",
      platformArch: "linux-x64",
      components: [
        {
          id: "orvlet",
          version: "0.1.0+aaaaaaaaaaaa",
          sha256: SHA,
          artifactPath: "components/linux-x64/orvlet/0.1.0+aaaaaaaaaaaa.tar.gz",
          mount: "orvlet",
        },
      ],
    }),
    "manifest-linux-x64.json",
    "2026.11.20.1",
    "linux-x64",
  );
  assert.equal(sharedManifest.components[0]?.mount, "orvlet");

  const legacyManifest = parseRemoteAssetManifest(
    JSON.stringify({
      schemaVersion: 1,
      appVersion: "2026.11.20.1",
      platformArch: "darwin-arm64",
      components: [
        {
          id: "orvlet",
          version: "0.1.0+aaaaaaaaaaaa",
          sha256: SHA,
          artifactPath: "components/darwin-arm64/orvlet/0.1.0+aaaaaaaaaaaa.tar.gz",
          mount: "orvlet/darwin-arm64",
        },
      ],
    }),
    "manifest-darwin-arm64.json",
    "2026.11.20.1",
    "darwin-arm64",
  );
  assert.equal(legacyManifest.components[0]?.mount, "orvlet/darwin-arm64");
});

test("buildRemoteAgentOfficialPluginSourceRelativePath builds both shared and legacy source paths", () => {
  assert.equal(
    buildRemoteAgentOfficialPluginSourceRelativePath({ runtimeResourceDir: "orvlet" }),
    "orvlet/packages",
  );
  assert.equal(
    buildRemoteAgentOfficialPluginSourceRelativePath({
      runtimeResourceDir: "orvlet",
      platformArch: "linux-arm64",
    }),
    "orvlet/linux-arm64/packages",
  );
});
