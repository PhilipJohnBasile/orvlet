// SEA code cache only for the runtime that generated it (specs/standalone-desktop.md, "Agent startup compile cache").
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error -- plain ESM build script without type declarations
import { shouldUseSeaCodeCache } from "../scripts/build-sea.mjs";
// @ts-expect-error -- plain ESM build script without type declarations
import { hostTarget } from "../scripts/sea-targets.mjs";

test("the host target with the downloaded Node uses the code cache; others do not", () => {
  const host = hostTarget();
  const foreign = host === "linux-x64" ? "darwin-arm64" : "linux-x64";
  assert.equal(shouldUseSeaCodeCache({ target: host }), true);
  assert.equal(shouldUseSeaCodeCache({ target: foreign }), false);
  assert.equal(shouldUseSeaCodeCache({ target: host, nodeBinaries: { [host]: "/opt/node" } }), false);
});
