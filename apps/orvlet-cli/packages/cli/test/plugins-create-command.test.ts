// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/plugins-create-command.test.ts
// `orvlet plugins create` (specs/plugin-creator.md): human and JSON output from the real scaffold
// and validator, a directory relative to the command's working directory, and a usage error.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { createOrvletPluginScaffold } from "../../bootstrap/src/plugin-scaffold.ts";
import { runPluginsCommand } from "../src/plugins-command.ts";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

async function run(root: string, args: string[], json = false) {
  const stdout = capture();
  const stderr = capture();
  const ctx = { argv: [], stdin: Readable.from([]), stdout: stdout.stream, stderr: stderr.stream } as never;
  const env = { PATH: process.env.PATH, HOME: root, ORVLET_DATA_BASE_DIR: root, ORVLET_STORAGE_DIR: join(root, ".orvlet") };
  const code = await runPluginsCommand(ctx, { json, force: false } as never, {
    cwd: () => join(root, "work"),
    env,
    skipUserConfig: true,
    createPluginScaffold: createOrvletPluginScaffold,
  }, args);
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

test("plugins create writes a valid plugin and prints how to try it", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugins-create-")));
  try {
    await mkdir(join(root, "work"), { recursive: true });
    const human = await run(root, ["create", "notes-helper"]);
    assert.equal(human.code, 0, human.stderr);
    const directory = join(root, "work", "notes-helper");
    assert.match(human.stdout, new RegExp(`Created plugin notes-helper in the local development marketplace notes-helper-dev: ${directory}`, "u"));
    assert.match(human.stdout, /Plugin manifest is valid\. Try it with:\n {2}orvlet plugins marketplace add .*notes-helper\n {2}orvlet plugins install notes-helper@notes-helper-dev/u);
    assert.ok((await stat(join(directory, "plugins", "notes-helper", ".claude-plugin", "plugin.json"))).isFile());

    const json = await run(root, ["create", "second-one"], true);
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout) as { ok: boolean; plugin: string; marketplace: string; files: string[]; next: string[] };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.plugin, "second-one");
    assert.equal(parsed.marketplace, "second-one-dev");
    assert.equal(parsed.files.length, 5);

    const again = await run(root, ["create", "notes-helper"]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists and is not empty/u);
    const usage = await run(root, ["create"]);
    assert.equal(usage.code, 1);
    assert.match(usage.stderr, /create <directory> +Create a new plugin in a local development marketplace/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
