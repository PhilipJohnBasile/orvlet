// Run with: pnpm exec tsx --test tests/browser-extensions-row973.test.ts
// Row 973: unpacked extensions of the built-in browser's shared profile (specs/browser-use.md,
// "Browser management"), with a recording stand-in for Electron's session.extensions.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  BrowserExtensions,
  readExtensionManifest,
  type ExtensionSessionLike,
  type LoadedExtensionLike,
} from "../packages/desktop/src/main/browserView/browserExtensions.ts";

function fakeSession(): ExtensionSessionLike & { loaded: Map<string, LoadedExtensionLike>; calls: string[] } {
  const loaded = new Map<string, LoadedExtensionLike>();
  const calls: string[] = [];
  let next = 1;
  return {
    loaded,
    calls,
    async loadExtension(path, options) {
      calls.push(`load ${path} fileAccess=${String(options?.allowFileAccess)}`);
      const manifest = JSON.parse(await readFile(join(path, "manifest.json"), "utf8")) as { name: string; version: string };
      if (manifest.name === "Broken") throw new Error("Chromium refused it");
      const extension = { id: `ext-${next++}`, name: manifest.name, version: manifest.version, path };
      loaded.set(extension.id, extension);
      return extension;
    },
    removeExtension(id) {
      calls.push(`remove ${id}`);
      loaded.delete(id);
    },
    getAllExtensions: () => [...loaded.values()],
  };
}

async function extensionFolder(dir: string, name: string, manifest: unknown): Promise<string> {
  const folder = join(dir, name);
  await mkdir(folder, { recursive: true });
  if (manifest !== undefined) await writeFile(join(folder, "manifest.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  return folder;
}

async function scratch(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-extensions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("a valid unpacked extension loads, persists, turns off and on, and is removed", async (t) => {
  const dir = await scratch(t);
  const session = fakeSession();
  const filePath = join(dir, "browser-extensions.json");
  const extensions = new BrowserExtensions({ filePath, session, logger: { warn: () => {} }, now: () => 42 });
  await extensions.initialize();
  const folder = await extensionFolder(dir, "dark", { manifest_version: 3, name: "Dark pages", version: "1.2.0" });
  const added = await extensions.add(folder);
  assert.equal(added.ok, true);
  assert.deepEqual(added.state.extensions, [
    { path: folder, enabled: true, loaded: true, name: "Dark pages", version: "1.2.0", id: "ext-1", manifestVersion: 3, addedAt: 42 },
  ]);
  assert.deepEqual(session.calls, [`load ${folder} fileAccess=false`], "file:// access stays off");
  assert.equal((await extensions.add(folder)).ok, false, "the same folder is not added twice");

  const off = await extensions.setEnabled(folder, false);
  assert.equal(off.extensions[0]!.loaded, false);
  assert.equal(session.loaded.size, 0);
  // A restart keeps it off.
  const restarted = new BrowserExtensions({ filePath, session: fakeSession(), logger: { warn: () => {} } });
  await restarted.initialize();
  assert.deepEqual(restarted.state().extensions.map((entry) => [entry.enabled, entry.loaded]), [[false, false]]);

  const on = await extensions.setEnabled(folder, true);
  assert.equal(on.extensions[0]!.loaded, true);
  // A restart loads the enabled extension again.
  const second = fakeSession();
  const again = new BrowserExtensions({ filePath, session: second, logger: { warn: () => {} } });
  await again.initialize();
  assert.equal(again.state().extensions[0]!.loaded, true);
  assert.equal(second.loaded.size, 1);

  const removed = await extensions.remove(folder);
  assert.deepEqual(removed.extensions, []);
  assert.equal(session.loaded.size, 0);
  assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), { version: 1, extensions: [] });
});

test("folders without a valid manifest, and extensions the browser refuses, are not saved", async (t) => {
  const dir = await scratch(t);
  const session = fakeSession();
  const extensions = new BrowserExtensions({ filePath: join(dir, "browser-extensions.json"), session, logger: { warn: () => {} } });
  await extensions.initialize();
  const cases: Array<[string, unknown, RegExp]> = [
    ["no-manifest", undefined, /no manifest\.json/u],
    ["bad-json", "{nope", /not valid JSON/u],
    ["old-version", { manifest_version: 1, name: "Old", version: "1" }, /manifest_version 2 or 3/u],
    ["refused", { manifest_version: 3, name: "Broken", version: "1" }, /could not load/u],
  ];
  for (const [name, manifest, message] of cases) {
    const result = await extensions.add(await extensionFolder(dir, name, manifest));
    assert.equal(result.ok, false, name);
    assert.match(result.ok ? "" : (result.message ?? ""), message, name);
  }
  assert.deepEqual(extensions.state().extensions, []);
  await assert.rejects(readExtensionManifest("relative/path"), /Choose an extension folder/u);
});
