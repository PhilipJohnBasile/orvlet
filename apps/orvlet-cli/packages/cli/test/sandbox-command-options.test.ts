// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/sandbox-command-options.test.ts
// `orvlet sandbox --private-tmp` and `--hide` (specs/cli-sandbox.md): parsing, what reaches the
// shared sandbox builder, the Seatbelt and bubblewrap rules they produce, and (on macOS) a real run.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { buildBubblewrapArgs, buildSeatbeltProfile, planCommandSandboxPaths } from "@orvlet/shared/command-sandbox-spawn";
import { parseSandboxCommand, runSandboxCommand } from "../src/sandbox-command.ts";

function run(argv: string[], cwd: string) {
  let stdout = "";
  let stderr = "";
  const sink = (append: (text: string) => void) =>
    new Writable({
      write(chunk, _encoding, callback) {
        append(chunk.toString());
        callback();
      },
    });
  return {
    command: {
      argv,
      stdin: Readable.from([""]),
      stdout: sink((text) => (stdout += text)),
      stderr: sink((text) => (stderr += text)),
      env: process.env,
      cwd: () => cwd,
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

test("--private-tmp and --hide parse as absolute paths, --hide repeats up to 64 times", () => {
  assert.deepEqual(parseSandboxCommand(["--private-tmp", "/p", "--hide", "/a", "--hide=/b", "--", "ls"]), {
    mode: "read-only",
    network: "off",
    privateTmp: "/p",
    hide: ["/a", "/b"],
    command: ["ls"],
  });
  assert.ok("error" in parseSandboxCommand(["--private-tmp", "relative", "--", "ls"]));
  assert.ok("error" in parseSandboxCommand(["--hide", "relative", "--", "ls"]));
  const many = Array.from({ length: 65 }, (_, index) => ["--hide", `/h${index}`]).flat();
  assert.match(String((parseSandboxCommand([...many, "--", "ls"]) as { error: string }).error), /At most 64/u);
});

test("the options reach the builder, set the temporary variables, and refuse unsafe folders", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sandbox-options-"));
  const work = join(base, "work");
  const scratch = join(base, "scratch");
  await mkdir(work);
  await mkdir(scratch, { mode: 0o700 });
  try {
    let seen: { privateTemporaryRoot?: string; hiddenPaths?: readonly string[] } = {};
    const dependencies = {
      detect: async () => ({ enforcement: "seatbelt" as const }),
      prepare: async (input: { privateTemporaryRoot?: string; hiddenPaths?: readonly string[] }) => {
        seen = input;
        return { file: "/usr/bin/env", prefixArgs: [], paths: { writableRoots: [], protectedSubpaths: [], protectedLiterals: [] } };
      },
    };
    const ok = run(["--cwd", work, "--private-tmp", scratch, "--hide", join(base, "secret"), "--", process.execPath, "-e", "process.stdout.write(process.env.TMPDIR + '|' + process.env.npm_config_cache)"], work);
    assert.equal(await runSandboxCommand(ok.command, dependencies), 0, ok.stderr());
    assert.ok(seen.privateTemporaryRoot?.endsWith("/scratch"));
    assert.deepEqual(seen.hiddenPaths, [join(base, "secret")]);
    assert.match(ok.stdout(), /\/scratch\/\|.*\/scratch\/npm-cache$/u);

    const inside = run(["--cwd", work, "--hide", join(work, "x"), "--", "ls"], work);
    assert.equal(await runSandboxCommand(inside.command, dependencies), 1);
    assert.match(inside.stderr(), /is inside the working directory/u);
    await chmod(scratch, 0o777);
    const shared = run(["--cwd", work, "--private-tmp", scratch, "--", "ls"], work);
    assert.equal(await runSandboxCommand(shared.command, dependencies), 1);
    assert.match(shared.stderr(), /must not be writable by others/u);
    const missing = run(["--cwd", work, "--private-tmp", join(base, "nope"), "--", "ls"], work);
    assert.equal(await runSandboxCommand(missing.command, dependencies), 1);
    assert.match(missing.stderr(), /does not exist/u);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("hidden paths become Seatbelt read and write denials after the allows, and bubblewrap mounts", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sandbox-hidden-"));
  try {
    await mkdir(join(base, "folder"));
    await writeFile(join(base, "file"), "x");
    const paths = await planCommandSandboxPaths({
      mode: "workspace-write",
      workspaceRoot: join(base, "folder"),
      privateTemporaryRoot: base,
      hiddenPaths: [join(base, "folder"), join(base, "file"), join(base, "absent")],
      homeDir: base,
    });
    assert.equal(paths.hiddenFolders?.length, 1);
    assert.equal(paths.hiddenFiles?.length, 1, "a path that does not exist is skipped");
    const profile = buildSeatbeltProfile({ mode: "workspace-write", network: "off", paths, privateStateRules: [] });
    const lines = profile.profile.split("\n");
    const deny = lines.findIndex((line) => line.startsWith("(deny file-read* file-write* (subpath (param \"HIDDEN_FOLDER_0\")"));
    assert.ok(deny > lines.findIndex((line) => line.startsWith("(allow file-write*")), "the denial comes after the writable roots");
    assert.match(profile.profile, /\(literal \(param "HIDDEN_FILE_0"\)\)/u);
    const bwrap = buildBubblewrapArgs({ network: "off", paths });
    assert.deepEqual(bwrap.slice(bwrap.indexOf("--tmpfs"), bwrap.indexOf("--tmpfs") + 2), ["--tmpfs", paths.hiddenFolders![0]]);
    assert.ok(bwrap.join(" ").includes(`--ro-bind /dev/null ${paths.hiddenFiles![0]}`));
    // The private folder replaces the shared temporary folders and the home tool caches.
    assert.ok(!paths.writableRoots.some((root) => root === "/private/tmp" || root.endsWith("/.npm")));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("real macOS sandbox: a hidden folder is unreadable, the private folder writable, the shared one not", { skip: process.platform !== "darwin" }, async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sandbox-real-options-"));
  const work = join(base, "work");
  const scratch = join(base, "scratch");
  const secret = join(base, "secret");
  await mkdir(work);
  await mkdir(scratch, { mode: 0o700 });
  await mkdir(secret);
  await writeFile(join(secret, "key"), "private\n");
  try {
    const script = [
      `if cat "${join(secret, "key")}" >/dev/null 2>&1; then echo read-secret; exit 3; fi`,
      'touch "$TMPDIR/ok" || exit 4',
      `if touch "${join(base, "shared-planted")}" 2>/dev/null; then echo wrote-shared; exit 5; fi`,
      "echo done > result.txt",
    ].join("\n");
    const real = run(["--cwd", work, "--mode", "workspace-write", "--private-tmp", scratch, "--hide", secret, "--", "/bin/sh", "-c", script], work);
    assert.equal(await runSandboxCommand(real.command), 0, `${real.stdout()}${real.stderr()}`);
    assert.equal(await readFile(join(work, "result.txt"), "utf8"), "done\n");
    assert.ok(existsSync(join(scratch, "ok")));
    assert.equal(existsSync(join(base, "shared-planted")), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
