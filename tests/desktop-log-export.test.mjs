// Diagnostic export runs in a fresh process. Its app and CLI paths must both use the disposable home.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

test("log archives omit dumps, the Host cache and links before ZIP and directory staging", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-log-export-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, ".orvlet", "v2");
  const dump = Buffer.from([0x4d, 0x44, 0x4d, 0x50, 0, 0xff, 0, 1]);
  const paths = [
    "crash/live/pending/test.dmp", "crash/archive/archived.dmp", "crash/archive/test.dmp.json",
    "cache/host-compile/v1/bytecode", "logs/accidental.DMP",
  ];
  for (const file of paths) {
    await mkdir(dirname(join(config, file)), { recursive: true });
    await writeFile(join(config, file), dump);
  }
  await writeFile(join(config, "logs/control.log"), "ordinary text\n");
  await symlink(join(config, paths[0]), join(config, "logs/alias.log"));
  await link(join(config, paths[0]), join(config, "logs/hard-link.log"));
  await writeFile(join(config, "logs/renamed.bin"), dump);
  await writeFile(join(config, "logs/control.bin"), Buffer.from([0, 1, 2, 3, 0xff, 0, 3]));
  await symlink(config, join(home, "linked-root"), "dir");
  await symlink(join(config, "crash/live"), join(config, "alias-directory"), "dir");
  const misplaced = join(home, "unexpected");
  await mkdir(join(misplaced, "log"), { recursive: true });
  await writeFile(join(misplaced, "log/external.log"), "outside the CLI directory");
  await symlink(misplaced, join(home, ".orvlet", "cli"), "dir");
  const result = join(home, "checked.json");
  await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { exportLogs } from "./packages/desktop/src/main/exportLogs.ts";
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    const { logger } = await import("./packages/desktop/src/main/logger.ts");
    const skips = [];
    logger.warn = (_label, details) => { if (details?.skippedCount) skips.push(details); };
    let staged;
    const result = await exportLogs({
      showItemInFolder: () => {},
      writeLogArchiveZip: async (_path, artifacts) => {
        staged = artifacts.files.map((file) => file.archivePath);
        throw new Error("exercise the directory fallback");
      },
    });
    const zip = await exportLogs({ showItemInFolder: () => {} });
    const linkedRoot = await exportLogs({
      getOrvletDataDir: () => join(process.env.HOME, "linked-root"), showItemInFolder: () => {},
    });
    await writeFile(join(process.env.HOME, "checked.json"), JSON.stringify({ skips, staged, result, zip, linkedRoot }));
  `], {
    cwd: join(import.meta.dirname, ".."),
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, ORVLET_DATA_BASE_DIR: home, ORVLET_HOME: join(home, ".orvlet") },
    timeout: 45_000,
  });
  const { skips, staged, result: exported, zip, linkedRoot } = JSON.parse(await readFile(result, "utf8"));
  assert.equal(exported.success, true, exported.error);
  const files = await readdir(exported.path, { recursive: true });
  for (const entries of [staged, files]) {
    assert.ok(entries.includes("logs/control.log"));
    assert.deepEqual(entries.filter((name) => /^(crash|cache|alias-directory)\/|\/alias\.log$|\.dmp$/iu.test(name)), []);
  }
  assert.ok(zip.success, zip.error);
  assert.match(zip.path, /\.zip$/u);
  const bytes = await readFile(zip.path);
  for (const path of ["logs/control.log", "logs/control.bin"]) {
    assert.ok(files.includes(path) && bytes.includes(path), path + " should be present in both outputs");
  }
  for (const path of [...paths, "logs/hard-link.log", "logs/renamed.bin", "logs/alias.log"]) {
    assert.equal(files.includes(path) || bytes.includes(path), false, path + " should be absent from both outputs");
  }
  assert.equal(files.includes(".orvlet/cli/log/external.log") || bytes.includes("external.log"), false);
  assert.deepEqual(skips, Array.from({ length: 2 }, () => [
    { skippedCount: 1, kind: "linked-root" }, { skippedCount: 2, kind: "file" },
  ]).flat());
  assert.equal(linkedRoot.success, false);
  assert.match(linkedRoot.error, /symbolic link/iu);
  assert.deepEqual(await readFile(join(config, paths[0])), dump);
});
