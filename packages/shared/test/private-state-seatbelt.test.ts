import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildPrivateStateSeatbeltProfile,
  orvletPrivateStateLocations,
  privateStateSeatbeltRules,
} from "../src/command-sandbox-spawn/index.js";

test("an oversized write exception refuses profile generation", async () => {
  const path = join("/fixture", "a".repeat(210));
  await assert.rejects(
    privateStateSeatbeltRules(
      {
        folders: [],
        filePrefixes: [],
        writeProtected: {
          areas: [{ path, except: ["writable-storage-folder"] }],
          folders: [],
          files: [],
          fixedFolders: [],
        },
      },
      async () => undefined,
    ),
    /Seatbelt's regex size limit/u,
  );
});

test("Seatbelt compiles private-state rules for long desktop paths and enforces them", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-seatbelt-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const desktop = join(root, "a".repeat(Math.max(1, 145 - root.length)), "Desktop");
  const session = join(desktop, "session");
  await mkdir(join(session, "Network"), { recursive: true });
  const privateFiles = [
    join(desktop, "Login Data.backup"),
    join(session, "cOoKiEs.tmp"),
    join(session, "Network", "state"),
  ];
  const readable = join(session, "Cookies-neighbor", "state");
  await mkdir(join(session, "Cookies-neighbor"));
  await Promise.all([...privateFiles, readable].map((file) => writeFile(file, "fixture")));
  const locations = orvletPrivateStateLocations({ ORVLET_DESKTOP_USER_DATA_DIR: desktop }, root);
  const { profile } = buildPrivateStateSeatbeltProfile(await privateStateSeatbeltRules(locations));
  const run = (...args: string[]) =>
    spawnSync("/usr/bin/sandbox-exec", ["-p", profile, ...args], { encoding: "utf8" });

  const compile = run("/usr/bin/true");
  assert.ifError(compile.error);
  assert.equal(compile.status, 0, compile.stderr);
  const allowed = run("/bin/cat", readable);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, "fixture");
  for (const file of privateFiles) {
    const denied = run("/bin/cat", file);
    assert.equal(denied.status, 1, denied.stderr);
    assert.match(denied.stderr, /Operation not permitted/u);
    assert.equal(denied.stdout, "");
  }
});
