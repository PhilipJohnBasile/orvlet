import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { retrieverRustFlags } from "../packages/desktop/scripts/prepare-orvlet-fim-retriever.mjs";
import { assertReleasePathPrivacy } from "../packages/desktop/scripts/mac-release-paths.mjs";

async function bundle(t) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-paths-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Orvlet.app");
  const resources = join(app, "Contents", "Resources");
  await mkdir(resources, { recursive: true });
  const options = { app, home: join(root, "build owner"), workspace: join(root, "repo name") };
  return { root, resources, options };
}

test("a home path spanning two binary chunks is refused without logging private paths", async (t) => {
  const { resources, options } = await bundle(t);
  await writeFile(join(resources, "helper"), Buffer.concat([
    Buffer.alloc(64 * 1024 - 3), Buffer.from(options.home + "/hidden/obj\0"),
  ]));
  await assert.rejects(assertReleasePathPrivacy(options), (error) =>
    error.message.includes("Contents/Resources/helper") && !error.message.includes(options.home) &&
    !error.message.includes("hidden"));
});

test("escaped checkout paths in an app archive are refused", async (t) => {
  const { resources, options } = await bundle(t);
  await writeFile(join(resources, "app.asar"), "file://" + encodeURI(options.workspace) + "/out");
  await assert.rejects(assertReleasePathPrivacy(options), /app\.asar/u);
});

test("user-specific macOS temporary roots are refused even in binary debug maps", async (t) => {
  const { resources, options } = await bundle(t);
  const hidden = ["/var", "folders", "xx", "a9_bc0".repeat(5)].join("/");
  const helper = join(resources, "ShortcutExtension");
  await writeFile(helper, Buffer.concat([
    Buffer.alloc(64 * 1024 - 23), Buffer.from(`/private${hidden}/T/DerivedData/Sources.o\0`),
  ]));
  await assert.rejects(assertReleasePathPrivacy(options), (error) =>
    error.message.includes("ShortcutExtension") && !error.message.includes(hidden));
  await writeFile(helper, "Generic temp root /var/folders/ or $TMPDIR");
  await assertReleasePathPrivacy(options);
  await symlink(`${hidden}/C/work`, join(resources, "stale"));
  await assert.rejects(assertReleasePathPrivacy(options), /Resources\/stale/u);
});

test("symlink destinations are checked without following them", async (t) => {
  const { root, resources, options } = await bundle(t);
  await writeFile(join(root, "external"), options.home + "/external");
  await symlink("../../../external", join(resources, "relative"));
  await symlink(".", join(resources, "cycle"));
  await writeFile(join(resources, "ok"), "orvlet-engine/src/codec.cpp");
  await assertReleasePathPrivacy(options);
  await symlink(options.home + "/private", join(resources, "absolute"));
  await assert.rejects(assertReleasePathPrivacy(options), /Contents\/Resources\/absolute/u);
});

test("the Rust retriever keeps existing flags and remaps local paths with spaces", () => {
  const separator = String.fromCharCode(31);
  const home = "/tmp/test builder";
  const source = home + "/work tree/native";
  const paths = ["--remap-path-prefix=" + home + "=.", "--remap-path-prefix=" + source + "=orvlet-engine"];
  const plain = { RUSTFLAGS: "-C opt-level=3" };
  const encoded = { ...plain, CARGO_ENCODED_RUSTFLAGS: ["--cfg", 'feature="test value"'].join(separator) };
  assert.deepEqual(retrieverRustFlags(plain, source, home).split(separator), ["-C", "opt-level=3", ...paths]);
  assert.deepEqual(retrieverRustFlags(encoded, source, home).split(separator), ["--cfg", 'feature="test value"', ...paths]);
});
