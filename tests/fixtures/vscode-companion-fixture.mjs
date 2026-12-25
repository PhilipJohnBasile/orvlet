// Disposable editor/desktop inputs; never reads or writes an existing editor profile.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { packageVsix } from "../../extensions/vscode/scripts/package-vsix.mjs";

export const SELECTION = 'export const fixtureSelection = "IDE_SELECTION_fixture_7c39";';
export const SECRET = "IDE_SECRET_fixture_a07d";
export const ANSWERS = ["Companion excluded-context result.", "Companion included-context result.", "Companion secret-filename result.", "Companion approved new task.", "Companion approved follow-up."];
export const CODE_APP = "/Applications/Visual Studio Code - Insiders.app";
export async function prepareCompanion(fixture) {
  const home = fixture.home, profile = join(home, "vscode-profile"), extensions = join(home, "vscode-extensions");
  await mkdir(join(profile, "User"), { recursive: true }); await mkdir(extensions);
  await writeFile(join(profile, "User/settings.json"), JSON.stringify({ "telemetry.telemetryLevel": "off", "update.mode": "none", "extensions.autoCheckUpdates": false, "extensions.autoUpdate": false, "extensions.ignoreRecommendations": true, "workbench.startupEditor": "none", "window.restoreWindows": "none", "workbench.enableExperiments": false }));
  await mkdir(join(fixture.workspace, "src"));
  const contents = new Map([
    [join(fixture.workspace, "src/app.ts"), `// Disposable companion selection fixture\n${SELECTION}\nexport const fixtureAlternate = "IDE_ALTERNATE_fixture_159b";\n`],
    [join(fixture.workspace, "src/helper.ts"), "export const helper = true;\n"],
    [join(fixture.workspace, ".env"), `DUMMY_ONLY=${SECRET}\n`],
    [join(home, "outside.ts"), 'export const outside = "IDE_OUTSIDE_fixture";\n'],
  ]);
  for (const [path, content] of contents) await writeFile(path, content, { mode: 0o444 });
  const { outFile } = await packageVsix();
  const bundle = await promisify(execFile)("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleExecutable", join(CODE_APP, "Contents/Info.plist")], { timeout: 5_000 });
  const executableName = bundle.stdout.trim();
  assert.ok(executableName.length > 0 && !executableName.includes("/") && !executableName.includes("\0"), "Installed bundle executable must be a basename");
  const executable = join(CODE_APP, "Contents/MacOS", executableName), cli = join(CODE_APP, "Contents/Resources/app/bin/code");
  await stat(executable);
  const args = ["--user-data-dir", profile, "--extensions-dir", extensions];
  const env = { ...fixture.env, ORVLET_MCP_BRIDGE_FILE: join(home, "electron-profile/mcp-bridge/bridge.json") };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  delete env.VSCODE_IPC_HOOK_CLI; delete env.VSCODE_PORTABLE;
  const install = await promisify(execFile)(cli, [...args, "--install-extension", outFile], { env, timeout: 90_000 });
  const listed = await promisify(execFile)(cli, [...args, "--list-extensions", "--show-versions"], { env, timeout: 30_000 });
  assert.match(listed.stdout, /orvlet\.orvlet-vscode@0\.1\.0/u);
  const version = JSON.parse(await readFile(join(CODE_APP, "Contents/Resources/app/package.json"), "utf8")).version;
  const product = JSON.parse(await readFile(join(CODE_APP, "Contents/Resources/app/product.json"), "utf8"));
  const expectedHashes = Object.fromEntries([...contents].map(([path, text]) => [path, digest(text)]));
  return { home, profile, extensions, executable, args, env, outFile, contents, expectedHashes,
    evidence: { version, commit: product.commit ?? null, executable, profile, extensions, installed: listed.stdout.trim(), vsixSHA256: digest(await readFile(outFile)), installExit: 0, installOutput: install.stdout.trim() } };
}
export function digest(value) { return createHash("sha256").update(value).digest("hex"); }
export async function verifyCompanionFiles(prepared) {
  for (const [path, expected] of Object.entries(prepared.expectedHashes)) assert.equal(digest(await readFile(path)), expected, path);
  return prepared.expectedHashes;
}
