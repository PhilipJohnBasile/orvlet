// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  compileDenyReadRules,
  denyReadEntryProblem,
  matchDenyReadRules,
  normalizePosixPath,
} from "../src/deny-read-rules.js";
import {
  maskedFileEntryProblem,
  maskedFilePathProblem,
  mergeMaskedFileEntries,
  resolveMaskedFilePath,
} from "../src/credential-masking.js";
import { wrapWithParentDeathWatchdog } from "../src/parent-death-watchdog.js";
import { resolveGodotBinary } from "../src/godot-playtest-node.js";
import { compactDatabase, inspectDatabase, openHolders } from "../src/storage-maintenance.js";
import { validateTerminalShellPath } from "../src/terminalShellPreference.js";
import { checkProjectFolder, normalizeProjectFolderPath } from "../src/project-folders.js";
import { listTerminalWorkflowsRequestSchema } from "../src/terminalWorkbenchProtocol.js";
import { DatabaseSync } from "node:sqlite";

test("deny-read rules normalize and enforce all 5 Windows path and glob spellings", () => {
  const entries = [
    "C:\\Vault\\keys.txt",
    "C:/Other/dir",
    "~\\.aws",
    "*.env",
    "secrets/**",
  ];
  for (const entry of entries) {
    assert.equal(denyReadEntryProblem(entry), undefined, `expected valid entry: ${entry}`);
  }
  assert.ok(denyReadEntryProblem("..\\escape.txt"));

  const compiled = compileDenyReadRules(entries, {
    workspaceRoots: ["C:\\repo"],
    homeDir: "C:\\Users\\alice",
  });

  assert.equal(matchDenyReadRules(compiled, "C:\\Vault\\keys.txt"), "C:\\Vault\\keys.txt");
  assert.equal(matchDenyReadRules(compiled, "c:/vault/KEYS.TXT"), "C:\\Vault\\keys.txt");
  assert.equal(matchDenyReadRules(compiled, "C:\\Other\\dir\\nested.json"), "C:/Other/dir");
  assert.equal(matchDenyReadRules(compiled, "C:\\Users\\alice\\.aws\\credentials"), "~\\.aws");
  assert.equal(matchDenyReadRules(compiled, "C:\\repo\\.env"), "*.env");
  assert.equal(matchDenyReadRules(compiled, "C:\\repo\\prod.ENV"), "*.env");
  assert.equal(matchDenyReadRules(compiled, "C:\\repo\\secrets\\token.json"), "secrets/**");
  assert.equal(matchDenyReadRules(compiled, "C:\\repo\\src\\index.ts"), undefined);
});

test("deny-read rules preserve exact POSIX semantics alongside Windows support", () => {
  assert.equal(normalizePosixPath("/work/a/../b/"), "/work/b");
  assert.equal(normalizePosixPath("c:\\work\\a\\..\\b\\"), "C:/work/b");

  const posix = compileDenyReadRules(["/etc/hosts", "~/.ssh", "**/*.pem"], {
    workspaceRoots: ["/work/app"],
    homeDir: "/home/dev",
  });
  assert.equal(matchDenyReadRules(posix, "/etc/hosts"), "/etc/hosts");
  assert.equal(matchDenyReadRules(posix, "/home/dev/.ssh/id_ed25519"), "~/.ssh");
  assert.equal(matchDenyReadRules(posix, "/work/app/certs/prod.pem"), "**/*.pem");
  assert.equal(matchDenyReadRules(posix, "/work/app/src/app.ts"), undefined);
});

test("credential masking accepts Windows drive, UNC, and home-relative paths while rejecting roots and traversal", () => {
  assert.equal(maskedFilePathProblem("C:\\Users\\alice\\.aws\\credentials"), undefined);
  assert.equal(maskedFilePathProblem("C:/Users/alice/.netrc"), undefined);
  assert.equal(maskedFilePathProblem("~\\.aws\\credentials"), undefined);
  assert.equal(maskedFilePathProblem("\\\\fileserver\\secrets\\token.json"), undefined);

  assert.ok(maskedFilePathProblem("C:\\"));
  assert.ok(maskedFilePathProblem("C:/"));
  assert.ok(maskedFilePathProblem("C:\\Users\\..\\etc\\passwd"));
  assert.ok(maskedFilePathProblem("~\\..\\escape"));
  assert.ok(maskedFilePathProblem("relative\\file.txt"));

  assert.equal(
    resolveMaskedFilePath("C:\\Users\\alice\\.aws\\credentials", "C:\\Users\\alice"),
    "C:/Users/alice/.aws/credentials",
  );
  assert.equal(
    resolveMaskedFilePath("~\\.aws\\credentials", "C:\\Users\\alice"),
    "C:/Users/alice/.aws/credentials",
  );
  assert.equal(
    maskedFileEntryProblem({ path: "C:\\Users\\alice\\.aws\\credentials", spans: ["AKIA[0-9A-Z]{16}"] }),
    undefined,
  );
  const merged = mergeMaskedFileEntries(
    [
      { path: "C:\\Users\\alice\\.aws\\credentials", spans: ["AKIA[0-9A-Z]{16}"] },
      { path: "~\\.aws\\credentials", spans: ["SECRET_[0-9]+"] },
    ],
    "C:\\Users\\alice",
  );
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]?.spans, ["AKIA[0-9A-Z]{16}", "SECRET_[0-9]+"]);
});

test("wrapWithParentDeathWatchdog returns command unchanged on win32 and wraps on POSIX", () => {
  const win = wrapWithParentDeathWatchdog("C:\\Program Files\\node\\node.exe", ["script.js"], {
    platform: "win32",
  });
  assert.equal(win.wrapped, false);
  assert.equal(win.file, "C:\\Program Files\\node\\node.exe");
  assert.deepEqual(win.args, ["script.js"]);

  const mac = wrapWithParentDeathWatchdog("/usr/bin/env", ["node"], { platform: "darwin" });
  assert.equal(mac.wrapped, true);
  assert.equal(mac.file, "/bin/sh");
});

test("resolveGodotBinary checks .exe binaries on win32 PATH", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-godot-win-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakeExe = join(dir, "godot.exe");
  await writeFile(fakeExe, "stub", "utf8");
  await chmod(fakeExe, 0o755);

  const found = await resolveGodotBinary({
    platform: "win32",
    env: { PATH: dir },
  });
  assert.equal(found.ok, true);
  if (found.ok) {
    assert.equal(found.path, fakeExe);
    assert.equal(found.source, "path");
  }
});

test("storage maintenance skips lsof on win32 and compacts safely after closing handle", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-win-storage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT)");
  const insert = db.prepare("INSERT INTO items (body) VALUES (?)");
  for (let i = 0; i < 600; i += 1) insert.run("v".repeat(500));
  db.exec("DELETE FROM items WHERE id > 20");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();

  assert.deepEqual(openHolders(dbPath, "win32"), { holders: [] });
  const before = inspectDatabase(dbPath);
  assert.ok(before.reclaimableBytes > 100_000);

  const outcome = compactDatabase(dbPath, { platform: "win32" });
  assert.equal(outcome.status, "compacted", outcome.message);
  const after = inspectDatabase(dbPath);
  assert.equal(after.reclaimableBytes, 0);
  assert.ok(after.sizeBytes < before.sizeBytes / 2);
});

test("Windows Program Files shells are accepted while argument smuggling is rejected", () => {
  assert.deepEqual(
    validateTerminalShellPath("C:\\Program Files\\PowerShell\\7\\pwsh.exe"),
    { ok: true, path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
  );
  assert.deepEqual(
    validateTerminalShellPath("C:\\Program Files\\Git\\bin\\bash.exe"),
    { ok: true, path: "C:\\Program Files\\Git\\bin\\bash.exe" },
  );
  // Argument smuggling after `.exe` or spaces in leaf executable name remain rejected.
  assert.equal(validateTerminalShellPath("C:\\Windows\\System32\\cmd.exe /c evil.exe").ok, false);
  assert.equal(validateTerminalShellPath("C:\\Program Files\\Git\\bin\\bash.exe -c foo.exe").ok, false);
  assert.equal(validateTerminalShellPath("C:\\Users\\dev\\not a shell.txt").ok, false);
  assert.equal(validateTerminalShellPath("/bin/zsh -c evil").ok, false);
});

test("multi-folder projects and terminal workbench accept Windows absolute paths and reject drive roots", () => {
  assert.equal(normalizeProjectFolderPath("C:\\dev\\shared\\..\\lib\\"), "C:/dev/lib");
  assert.equal(
    checkProjectFolder("C:\\dev\\lib", {
      primaryFolder: "C:\\dev\\app",
      homeFolder: "C:\\Users\\alice",
    }),
    null,
  );
  assert.equal(
    checkProjectFolder("C:\\", {
      primaryFolder: "C:\\dev\\app",
      homeFolder: "C:\\Users\\alice",
    }),
    "root",
  );
  assert.equal(
    checkProjectFolder("C:\\dev\\app\\sub", {
      primaryFolder: "C:\\dev\\app",
      homeFolder: "C:\\Users\\alice",
    }),
    "inside_primary",
  );
  assert.equal(
    checkProjectFolder("c:\\users\\alice\\.ssh", {
      primaryFolder: "C:\\dev\\app",
      homeFolder: "C:\\Users\\alice",
    }),
    "sensitive",
  );

  const parsedWinWorkflowReq = listTerminalWorkflowsRequestSchema.safeParse({
    workspacePath: "C:\\dev\\Orvlet",
  });
  assert.equal(parsedWinWorkflowReq.success, true);
  assert.equal(
    listTerminalWorkflowsRequestSchema.safeParse({ workspacePath: "relative\\path" }).success,
    false,
  );
});
