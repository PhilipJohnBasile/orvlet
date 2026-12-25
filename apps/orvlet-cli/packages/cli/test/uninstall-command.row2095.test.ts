// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/uninstall-command.row2095.test.ts
// `orvlet uninstall` (specs/cli-uninstall.md) against temporary files: plan, refusal without a terminal,
// data kept by default, per-item report, other files untouched.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";
import { planUninstall, resolveUserDataDirectory, runUninstallCommand } from "../src/uninstall-command.ts";

function capture() {
  let value = "";
  const stream = new Writable({ write(chunk, _e, cb) { value += String(chunk); cb(); } });
  return { stream, text: () => value };
}

async function withInstall(run: (ctx: { dir: string; binary: string; data: string; home: string }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-uninstall-"));
  try {
    const home = join(dir, "home");
    const data = join(home, ".orvlet");
    const bin = join(dir, "bin");
    await mkdir(data, { recursive: true });
    await mkdir(bin);
    const binary = join(bin, "orvlet");
    await writeFile(binary, "binary");
    await writeFile(`${binary}.previous`, "old");
    await writeFile(join(bin, ".orvlet-update-2.0.0"), "partial");
    await writeFile(join(bin, "other-tool"), "not ours");
    await writeFile(join(data, "settings.json"), "{}");
    await run({ dir, binary, data, home });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function context(argv: string[], ctx: { binary: string; home: string; data: string }, input = "", tty = true) {
  const out = capture();
  const err = capture();
  const stdin = Object.assign(Readable.from([input]), { isTTY: tty });
  return {
    out,
    err,
    ctx: {
      argv,
      stdin,
      stdout: out.stream,
      stderr: err.stream,
      env: { ORVLET_STORAGE_DIR: ctx.data } as NodeJS.ProcessEnv,
      install: { isSea: true, execPath: ctx.binary, scriptPath: undefined },
      home: ctx.home,
    },
  };
}

test("without a terminal and without --yes nothing is changed", async () => {
  await withInstall(async (paths) => {
    const { ctx, err } = context([], paths, "", false);
    assert.equal(await runUninstallCommand(ctx), 1);
    assert.match(err.text(), /Pass --yes/u);
    assert.equal((await stat(paths.binary)).isFile(), true);
  });
});

test("--yes removes the executable, previous binary and staged downloads, keeps data and other tools", async () => {
  await withInstall(async (paths) => {
    const { ctx, out } = context(["--yes"], paths);
    assert.equal(await runUninstallCommand(ctx), 0);
    const text = out.text();
    assert.match(text, /will remove/u);
    assert.match(text, /changed no shell profile or PATH/u);
    assert.match(text, /removed\s+.*orvlet\n/u);
    assert.match(text, /kept\s+.*\.orvlet/u);
    const left = await readdir(join(paths.binary, ".."));
    assert.deepEqual(left, ["other-tool"]);
    assert.equal((await stat(join(paths.data, "settings.json"))).isFile(), true);
  });
});

test("--yes --delete-data also removes the data folder and a rerun reports not found", async () => {
  await withInstall(async (paths) => {
    const first = context(["--yes", "--delete-data"], paths);
    assert.equal(await runUninstallCommand(first.ctx), 0);
    await assert.rejects(stat(paths.data));
    const second = context(["--yes"], paths);
    assert.equal(await runUninstallCommand(second.ctx), 0);
    assert.match(second.out.text(), /not found\s+.*orvlet\n/u);
  });
});

test("interactive: declining the first question changes nothing; data question defaults to keep", async () => {
  await withInstall(async (paths) => {
    const no = context([], paths, "n\n");
    assert.equal(await runUninstallCommand(no.ctx), 1);
    assert.equal((await stat(paths.binary)).isFile(), true);
    const yes = context([], paths, "y\n\n");
    assert.equal(await runUninstallCommand(yes.ctx), 0);
    assert.equal((await stat(paths.data)).isDirectory(), true);
  });
});

test("non-standalone installs refuse; the data folder is never the home directory; light command routing", async () => {
  await withInstall(async (paths) => {
    const { ctx, out } = context(["--yes"], paths);
    ctx.install = { isSea: false, execPath: process.execPath, scriptPath: "/x/y.js" };
    assert.equal(await runUninstallCommand(ctx), 1);
    assert.match(out.text(), /not a standalone binary/u);
    assert.equal(await resolveUserDataDirectory({ ORVLET_STORAGE_DIR: paths.home }, paths.home), null);
    assert.equal(await resolveUserDataDirectory({ ORVLET_STORAGE_DIR: "/" }, paths.home), null);
    assert.equal((await planUninstall(paths.binary, null)).some((item) => item.kind === "data"), false);
  });
  assert.equal(isLightCommandInvocation(["uninstall", "--yes"]), true);
});
