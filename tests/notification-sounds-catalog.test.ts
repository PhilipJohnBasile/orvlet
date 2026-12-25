// Run with: pnpm exec tsx --test tests/notification-sounds-catalog.test.ts
// Notification sounds beyond the bundled two (specs/app-ui-refresh-2026-10.md §12, ledger row 1843):
// the system sounds of macOS, imported audio files and their native playback, and the request
// handler Settings talks to. Real folders in a temp directory; only the system player is a stand-in.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNotificationSoundCatalog, NATIVE_SOUND_MAX_MS } from "../packages/desktop/src/main/desktopNotificationSounds.ts";
import { handleNotificationSoundOp } from "../packages/desktop/src/main/desktopNotificationSoundOps.ts";
import { IMPORTED_SOUND_MAX_BYTES, IMPORTED_SOUND_MAX_COUNT } from "../packages/shared/src/notification-sounds.ts";

async function fixture(t: test.TestContext, platform: NodeJS.Platform = "darwin") {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sounds-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const systemDirectory = join(base, "system");
  const importDirectory = join(base, "user", "notification-sounds");
  await mkdir(systemDirectory, { recursive: true });
  for (const name of ["Glass.aiff", "Sosumi.aiff", "Blow.aiff", "notes.txt", "..hidden.aiff"]) await writeFile(join(systemDirectory, name), "audio");
  await writeFile(join(systemDirectory, "Ping.caf"), "audio");
  const spawned: Array<{ command: string; args: string[] }> = [];
  let exitCode: number | null = 0;
  const handlers = new Map<string, (code?: number | null) => void>();
  let ids = 0;
  const catalog = createNotificationSoundCatalog({
    platform,
    systemDirectory,
    importDirectory,
    newId: () => `0a1b2c3d-0a1b-4c3d-8a1b-${String((ids += 1)).padStart(12, "0")}`,
    spawnPlayer: (command, args) => {
      spawned.push({ command, args });
      const child = {
        on: (event: string, handler: (code?: number | null) => void) => {
          handlers.set(event, handler);
          if (event === "exit" && exitCode !== undefined) queueMicrotask(() => handler(exitCode));
          return child;
        },
        kill: () => handlers.get("exit")?.(null),
        unref: () => undefined,
      };
      return child as never;
    },
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  const audio = join(base, "ding.wav");
  await writeFile(audio, "RIFFdata");
  return { base, systemDirectory, importDirectory, catalog, spawned, audio, setExit: (code: number | null) => (exitCode = code) };
}

test("system sounds are the audio files of the system folder, on macOS only", async (t) => {
  const mac = await fixture(t);
  assert.deepEqual(
    (await mac.catalog.listSystem()).map((option) => option.choice),
    ["system:Blow", "system:Glass", "system:Ping", "system:Sosumi"],
  );
  const other = await fixture(t, "linux");
  assert.deepEqual(await other.catalog.listSystem(), []);
  assert.equal(await other.catalog.playNative("system:Glass"), false, "no system player off macOS");
  assert.equal(other.spawned.length, 0);
});

test("importing copies a small audio file under a generated name and remembers the original name", async (t) => {
  const { catalog, audio, importDirectory } = await fixture(t);
  const result = await catalog.importFile(audio);
  assert.deepEqual(result, { ok: true, choice: "file:0a1b2c3d-0a1b-4c3d-8a1b-000000000001.wav" });
  assert.deepEqual(await catalog.listImported(), [{ choice: "file:0a1b2c3d-0a1b-4c3d-8a1b-000000000001.wav", label: "ding.wav" }]);
  assert.equal(await readFile(join(importDirectory, "0a1b2c3d-0a1b-4c3d-8a1b-000000000001.wav"), "utf8"), "RIFFdata");
  // The user's file is left alone, and removing an imported sound removes only the copy.
  assert.equal(await readFile(audio, "utf8"), "RIFFdata");
  assert.equal(await catalog.remove("file:0a1b2c3d-0a1b-4c3d-8a1b-000000000001.wav"), true);
  assert.deepEqual(await catalog.listImported(), []);
  assert.equal(await readFile(audio, "utf8"), "RIFFdata");
  assert.equal(await catalog.remove("system:Glass"), false, "a system sound is never removed");
});

test("only a regular, small, non-empty audio file is imported", async (t) => {
  const { catalog, base, importDirectory } = await fixture(t);
  await writeFile(join(base, "notes.txt"), "text");
  assert.match((await catalog.importFile(join(base, "notes.txt")) as { error: string }).error, /audio file/u);
  assert.match((await catalog.importFile(join(base, "missing.wav")) as { error: string }).error, /could not be found/u);
  await mkdir(join(base, "folder.wav"));
  assert.match((await catalog.importFile(join(base, "folder.wav")) as { error: string }).error, /not a folder or a link/u);
  await symlink(join(base, "notes.txt"), join(base, "link.wav"));
  assert.match((await catalog.importFile(join(base, "link.wav")) as { error: string }).error, /not a folder or a link/u);
  await writeFile(join(base, "empty.wav"), "");
  assert.match((await catalog.importFile(join(base, "empty.wav")) as { error: string }).error, /empty/u);
  await writeFile(join(base, "huge.wav"), Buffer.alloc(IMPORTED_SOUND_MAX_BYTES + 1));
  assert.match((await catalog.importFile(join(base, "huge.wav")) as { error: string }).error, /under 5 MB/u);
  assert.deepEqual(await readdir(importDirectory).catch(() => []), [], "nothing was copied");
});

test("at most ten imported sounds are kept", async (t) => {
  const { catalog, audio } = await fixture(t);
  for (let index = 0; index < IMPORTED_SOUND_MAX_COUNT; index += 1) assert.equal((await catalog.importFile(audio)).ok, true);
  const refused = await catalog.importFile(audio);
  assert.equal(refused.ok, false);
  assert.match((refused as { error: string }).error, /Remove one/u);
});

test("a native choice resolves only inside its own folder", async (t) => {
  const { catalog, audio, systemDirectory } = await fixture(t);
  assert.equal(await catalog.resolveNativePath("system:Glass"), join(systemDirectory, "Glass.aiff"));
  assert.equal(await catalog.resolveNativePath("system:Ping"), join(systemDirectory, "Ping.caf"));
  assert.equal(await catalog.resolveNativePath("system:Nope"), null);
  assert.equal(await catalog.resolveNativePath("default"), null);
  assert.equal(await catalog.resolveNativePath("none"), null);
  // A traversal never validates as a choice name, and a made-up file id is not on disk.
  assert.equal(await catalog.resolveNativePath("system:../../etc/passwd" as never), null);
  assert.equal(await catalog.resolveNativePath("file:../../etc/passwd" as never), null);
  assert.equal(await catalog.resolveNativePath("file:0a1b2c3d-0a1b-4c3d-8a1b-0a1b2c3d4e5f.wav"), null);
  const imported = await catalog.importFile(audio);
  assert.equal(imported.ok, true);
  assert.ok(await catalog.resolveNativePath((imported as { choice: never }).choice));
});

test("playing a native choice runs the system player on the resolved file only", async (t) => {
  const { catalog, spawned, systemDirectory, setExit } = await fixture(t);
  assert.equal(await catalog.playNative("system:Glass"), true);
  assert.deepEqual(spawned, [{ command: "/usr/bin/afplay", args: [join(systemDirectory, "Glass.aiff")] }]);
  setExit(1);
  assert.equal(await catalog.playNative("system:Glass"), false, "a failing player reports it");
  assert.equal(await catalog.playNative("system:Missing"), false);
  assert.equal(spawned.length, 2, "an unresolved choice starts no process");
  assert.equal(await catalog.playNative("classic"), false);
  assert.ok(NATIVE_SOUND_MAX_MS > 0);
});

test("the request handler validates requests and answers lists, imports and previews", async (t) => {
  const { catalog, audio, spawned } = await fixture(t);
  const logger = { info: () => undefined, warn: () => undefined };
  const op = (raw: unknown) => handleNotificationSoundOp(raw, logger, catalog);

  const listed = await op({ op: "list" });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.ok && listed.system.map((option) => option.label), ["Blow", "Glass", "Ping", "Sosumi"]);

  const imported = await op({ op: "import", path: audio });
  assert.equal(imported.ok && imported.imported_choice, "file:0a1b2c3d-0a1b-4c3d-8a1b-000000000001.wav");
  assert.deepEqual(imported.ok && imported.imported.map((option) => option.label), ["ding.wav"]);

  assert.deepEqual(await op({ op: "import", path: join(audio, "..", "nope.wav") }), { ok: false, error: "That file could not be found." });
  assert.equal((await op({ op: "bogus" })).ok, false);
  assert.equal((await op({ op: "preview", choice: "system:../x" })).ok, false);
  assert.equal((await op({ op: "import", path: "" })).ok, false);

  // Bundled previews play in the window; native previews play here.
  assert.equal((await op({ op: "preview", choice: "classic" })) .ok && (await op({ op: "preview", choice: "classic" })).ok, true);
  assert.equal(spawned.length, 0);
  const native = await op({ op: "preview", choice: "system:Glass" });
  assert.equal(native.ok && native.playedByMain, true);
  assert.equal(spawned.length, 1);
  assert.deepEqual(await op({ op: "preview", choice: "system:Nope" }), { ok: false, error: "That sound cannot be played on this computer." });

  const removed = await op({ op: "remove", choice: "file:0a1b2c3d-0a1b-4c3d-8a1b-000000000001.wav" });
  assert.deepEqual(removed.ok && removed.imported, []);
});
