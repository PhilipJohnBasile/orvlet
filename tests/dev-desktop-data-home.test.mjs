// Row 1623 hygiene (specs/conversation-import-wizard.md): the isolated dev
// data home defaults to the OS temp directory, never into the checkout, and
// an explicit ORVLET_DATA_BASE_DIR override is preserved unchanged.
// Run with: node --test tests/dev-desktop-data-home.test.mjs
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEV_DESKTOP_DATA_HOME_NAME,
  resolveDevDesktopDataBaseDir,
} from "../scripts/dev-desktop-data-home.mjs";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("explicit ORVLET_DATA_BASE_DIR wins unchanged", () => {
  assert.equal(
    resolveDevDesktopDataBaseDir({ ORVLET_DATA_BASE_DIR: "/Volumes/Data/dev-home" }, "/tmp/fake"),
    "/Volumes/Data/dev-home",
  );
  // Even an explicit checkout-relative override is the caller's choice, kept as-is.
  assert.equal(
    resolveDevDesktopDataBaseDir({ ORVLET_DATA_BASE_DIR: "relative/home" }, "/tmp/fake"),
    "relative/home",
  );
});

test("unset or blank ORVLET_DATA_BASE_DIR defaults under the temp directory", () => {
  const expected = join("/tmp/fake", DEV_DESKTOP_DATA_HOME_NAME);
  assert.equal(resolveDevDesktopDataBaseDir({}, "/tmp/fake"), expected);
  assert.equal(resolveDevDesktopDataBaseDir({ ORVLET_DATA_BASE_DIR: "" }, "/tmp/fake"), expected);
  assert.equal(
    resolveDevDesktopDataBaseDir({ ORVLET_DATA_BASE_DIR: "   " }, "/tmp/fake"),
    expected,
  );
});

test("the real default is under tmpdir() and outside this checkout", () => {
  const resolved = resolveDevDesktopDataBaseDir({});
  assert.equal(resolved, join(tmpdir(), DEV_DESKTOP_DATA_HOME_NAME));
  assert.ok(
    !resolve(resolved).startsWith(`${repoRoot}/`),
    `default ${resolved} must not be inside the checkout ${repoRoot}`,
  );
  // The historical defect shape: a data home under <checkout>/node_modules.
  assert.ok(!resolved.includes(join("node_modules", `.${DEV_DESKTOP_DATA_HOME_NAME}`)));
});

test("a harness-set HOME inside the checkout does not move the default", () => {
  const resolved = resolveDevDesktopDataBaseDir(
    { HOME: join(repoRoot, "node_modules") },
    "/tmp/fake",
  );
  assert.equal(resolved, join("/tmp/fake", DEV_DESKTOP_DATA_HOME_NAME));
});
