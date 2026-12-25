// Run with: pnpm exec tsx --test tests/cli-link.row3171.test.ts
// Settings → About → Command line (specs/project-theme-cli.md, row 3171): the launcher is written only into an
// existing writable folder, never replaces a file it did not write, runs the command it names with the user's
// arguments, and is removed only when it carries Orvlet's marker.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { CLI_LINK_MARKER } from "../packages/shared/src/cli-link.ts";
import { buildCliLauncher, cliLinkState, installCliLinkFile, listCliLinkFolders, removeCliLinkFile } from "../packages/desktop/src/main/cliLink/cliLinkCore.ts";

const exec = promisify(execFile);

async function sandbox() {
  const base = await mkdtemp(join(tmpdir(), "orvlet-cli-link-"));
  return { base, done: () => rm(base, { recursive: true, force: true }) };
}

test("the launcher quotes its command, carries the marker and passes the user's arguments through", async (t) => {
  const { base, done } = await sandbox();
  t.after(done);
  const tool = join(base, "it's a tool.sh");
  await writeFile(tool, '#!/bin/sh\nprintf "%s|%s|%s" "$FROM_LAUNCHER" "$1" "$2"\n', { mode: 0o755 });
  const text = buildCliLauncher({ command: tool, args: [], env: { FROM_LAUNCHER: "yes" } });
  assert.ok(text.includes(CLI_LINK_MARKER));
  const bin = join(base, "bin");
  await mkdir(bin);
  const installed = await installCliLinkFile(bin, { command: tool, args: [], env: { FROM_LAUNCHER: "yes" } });
  assert.equal(installed.ok, true, installed.message);
  const out = await exec(join(bin, "orvlet"), ["project list", "two words"]);
  assert.equal(out.stdout, "yes|project list|two words", "arguments reach the command unchanged");
});

test("an existing file named orvlet is never replaced or removed; our own launcher is installed once and removable", async (t) => {
  const { base, done } = await sandbox();
  t.after(done);
  const bin = join(base, "bin");
  await mkdir(bin);
  const launcher = { command: "/bin/echo", args: ["x"], env: {} };
  await writeFile(join(bin, "orvlet"), "#!/bin/sh\necho mine\n");
  const refused = await installCliLinkFile(bin, launcher);
  assert.equal(refused.ok, false);
  assert.match(refused.message, /left alone/u);
  assert.equal(await readFile(join(bin, "orvlet"), "utf8"), "#!/bin/sh\necho mine\n");
  assert.equal((await removeCliLinkFile(bin)).ok, false, "a file we did not write is not removed");
  assert.equal(await readFile(join(bin, "orvlet"), "utf8"), "#!/bin/sh\necho mine\n");
  await rm(join(bin, "orvlet"));
  assert.equal((await installCliLinkFile(bin, launcher)).ok, true);
  assert.match((await installCliLinkFile(bin, launcher)).message, /already installed/u);
  assert.equal((await removeCliLinkFile(bin)).ok, true);
  assert.match((await removeCliLinkFile(bin)).message, /no orvlet command/u);
  // A symlink named orvlet is someone else's file, not ours.
  await symlink("/bin/echo", join(bin, "orvlet"));
  assert.equal((await installCliLinkFile(bin, launcher)).ok, false);
  assert.equal((await removeCliLinkFile(bin)).ok, false);
});

test("only existing, writable folders are offered, PATH ones first, with the state of any orvlet there", async (t) => {
  const { base, done } = await sandbox();
  t.after(done);
  const writable = join(base, "writable");
  const readOnly = join(base, "readonly");
  await mkdir(writable);
  await mkdir(readOnly);
  await chmod(readOnly, 0o555);
  t.after(() => chmod(readOnly, 0o755).catch(() => undefined));
  await installCliLinkFile(writable, { command: "/bin/echo", args: [], env: {} });
  const folders = await listCliLinkFolders({ pathEnv: `${readOnly}:${join(base, "missing")}:${writable}:relative`, home: join(base, "home") });
  assert.deepEqual(folders.filter((entry) => entry.folder.startsWith(base)), [{ folder: writable, onPath: true, state: "ours" }]);
  const state = await cliLinkState({ pathEnv: writable, home: join(base, "home"), launcher: null });
  assert.equal(state.available, false);
  assert.match(state.unavailableReason ?? "", /could not be found/u);
});
