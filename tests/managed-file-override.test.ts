// Run with: pnpm exec tsx --test tests/managed-file-override.test.ts
// specs/managed-policy.md: ORVLET_MANAGED_REQUIREMENTS_FILE and ORVLET_MANAGED_POLICY_FILE are
// development and test overrides. A packaged app (code inside an .app bundle, or the app's own
// executable) ignores them, so a non-admin user cannot point Orvlet at a file of their own and drop
// the administrator's requirements.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "../packages/shared/src/managed-requirements.ts";
import {
  isPackagedOrvletInstall,
  loadManagedRequirements,
  managedFileOverride,
  managedRequirementsCandidatePaths,
} from "../packages/shared/src/managed-requirements-node.ts";

test("packaged installs are recognized by the module path or the app's own executable", () => {
  assert.equal(
    isPackagedOrvletInstall({ moduleFile: "/Applications/Orvlet.app/Contents/Resources/app.asar/out/main/index.js", execPath: "/usr/local/bin/node" }),
    true,
  );
  assert.equal(
    isPackagedOrvletInstall({ moduleFile: "/Applications/Orvlet.app/Contents/Resources/cli/dist/main.js", execPath: "/Applications/Orvlet.app/Contents/MacOS/Orvlet" }),
    true,
  );
  assert.equal(isPackagedOrvletInstall({ moduleFile: "/Users/me/src/other/x.js", execPath: "/Applications/Orvlet.app/Contents/MacOS/Orvlet" }), true);
  // Any letter case of the bundle suffix.
  assert.equal(
    isPackagedOrvletInstall({ moduleFile: "/Users/u/Orvlet.APP/Contents/Resources/app.asar/out/main/index.js", execPath: "/Users/u/Orvlet.APP/Contents/MacOS/Orvlet" }),
    true,
  );
  assert.equal(isPackagedOrvletInstall({ execPath: "/Applications/Orvlet.app/Contents/Frameworks/Orvlet Helper.app/Contents/MacOS/Orvlet Helper" }), true);
  // Only a bundle's own main executable counts, not any binary inside a bundle.
  assert.equal(isPackagedOrvletInstall({ moduleFile: "/Users/u/ex/x.js", execPath: "/Users/u/Tools.app/Contents/MacOS/node" }), false);
  // A copy whose bundle folder was renamed is the user's own copy (documented limit).
  assert.equal(
    isPackagedOrvletInstall({ moduleFile: "/Users/u/Orvlet.bundle/Contents/Resources/app.asar/out/main/index.js", execPath: "/Users/u/Orvlet.bundle/Contents/MacOS/Orvlet" }),
    false,
  );
  // A checkout, including the development Electron binary.
  assert.equal(
    isPackagedOrvletInstall({
      moduleFile: "/Users/me/git/Orvlet/packages/desktop/out/main/index.js",
      execPath: "/Users/me/git/Orvlet/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
    }),
    false,
  );
  assert.equal(isPackagedOrvletInstall({ moduleFile: "/Users/me/git/Orvlet/packages/shared/src/x.ts", execPath: "/usr/local/bin/node" }), false);
  // This test runs from the checkout.
  assert.equal(isPackagedOrvletInstall(), false);
});

test("a packaged install ignores the override and reads only the administrator's locations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-managed-override-"));
  try {
    const permissive = join(dir, "managed-requirements.json");
    await writeFile(permissive, JSON.stringify({ allowedPermissionModes: ["build", "edit", "yolo"] }));
    const env = { [MANAGED_REQUIREMENTS_FILE_ENV]: permissive, ORVLET_MANAGED_POLICY_FILE: permissive };

    assert.deepEqual(managedRequirementsCandidatePaths(env, "darwin", false), [permissive]);
    assert.deepEqual(managedRequirementsCandidatePaths(env, "darwin", true), [
      "/Library/Application Support/Orvlet/managed-requirements.json",
      "/etc/orvlet/managed-requirements.json",
    ]);
    assert.equal(managedFileOverride(env, "ORVLET_MANAGED_POLICY_FILE", true), undefined);
    assert.equal(managedFileOverride(env, "ORVLET_MANAGED_POLICY_FILE", false), permissive);

    // From the checkout the override is still read (tests and development).
    const state = await loadManagedRequirements({ env, platform: "darwin" });
    assert.equal(state.filePath, permissive);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
