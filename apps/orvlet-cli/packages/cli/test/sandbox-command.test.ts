import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { parseSandboxCommand, runSandboxCommand } from "../src/sandbox-command.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";
import { runLightCommand } from "../src/light-commands.ts";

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

function context(argv: string[], input = "") {
  const stdout = capture();
  const stderr = capture();
  return {
    command: {
      argv,
      stdin: Readable.from([input]),
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: process.env,
      cwd: () => process.cwd(),
    },
    stdout,
    stderr,
  };
}

// Only injected in tests of process plumbing. Real command tests below use the OS sandbox.
const processPlumbing = {
  detect: async () => ({ enforcement: "seatbelt" as const }),
  prepare: async () => ({
    file: "/usr/bin/env",
    prefixArgs: [],
    paths: { writableRoots: [], protectedSubpaths: [], protectedLiterals: [] },
  }),
};

test("sandbox parses strict options, defaults safely and preserves child argv exactly", () => {
  assert.deepEqual(parseSandboxCommand(["--", "echo", "a b", "$(false)", "", "--cwd", "other"]), {
    mode: "read-only",
    network: "off",
    hide: [],
    command: ["echo", "a b", "$(false)", "", "--cwd", "other"],
  });
  assert.deepEqual(
    parseSandboxCommand([
      "--mode=workspace-write",
      "--network",
      "on",
      "--cwd",
      "folder",
      "--",
      "ls",
    ]),
    { mode: "workspace-write", network: "on", cwd: "folder", hide: [], command: ["ls"] },
  );
  for (const argv of [
    [],
    ["echo"],
    ["--"],
    ["--", ""],
    ["--mode", "full-access", "--", "ls"],
    ["--network=allowlist", "--", "ls"],
    ["--cwd", "--", "ls"],
    ["--cwd=", "--", "ls"],
    ["--unsafe", "--", "ls"],
    ["--mode", "--network", "off", "--", "ls"],
  ]) {
    assert.ok("error" in parseSandboxCommand(argv), JSON.stringify(argv));
  }
});

test("sandbox help uses the lightweight route without resolving a cwd or starting runtime", async () => {
  assert.equal(isLightCommandInvocation(["sandbox", "--", "ls"]), true);
  const run = context(["sandbox", "--help"]);
  const code = await runLightCommand({
    ...run.command,
    cwd: () => {
      throw new Error("help must not resolve cwd");
    },
    version: "test",
  });
  assert.equal(code, 0);
  assert.match(run.stdout.text(), /Defaults: read-only, network off/u);
  assert.equal(run.stderr.text(), "");
});

test("unavailable enforcement and profile failures never run the requested executable", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sandbox-fail-"));
  const marker = join(base, "must-not-exist");
  try {
    const unavailable = context(["--", "/usr/bin/touch", marker]);
    assert.equal(
      await runSandboxCommand(unavailable.command, {
        detect: async () => ({ enforcement: "none" }),
        prepare: async () => {
          throw new Error("must not prepare");
        },
      }),
      1,
    );
    assert.match(unavailable.stderr.text(), /Sandbox unavailable.*Nothing was run/u);
    const failed = context(["--", "/usr/bin/touch", marker]);
    assert.equal(
      await runSandboxCommand(failed.command, {
        ...processPlumbing,
        prepare: async () => {
          throw new Error("profile construction refused");
        },
      }),
      1,
    );
    assert.match(failed.stderr.text(), /profile construction refused/u);
    const startup = context(["--", "/usr/bin/touch", marker]);
    assert.equal(
      await runSandboxCommand(startup.command, {
        ...processPlumbing,
        prepare: async () => ({
          ...(await processPlumbing.prepare()),
          file: "/bin/sh",
          prefixArgs: ["-c", "exit 71"],
        }),
      }),
      71,
    );
    await assert.rejects(stat(marker), { code: "ENOENT" });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("sandbox passes selected policy to the shared builder and streams literal arguments and stdin", async () => {
  const run = context(
    [
      "--mode",
      "workspace-write",
      "--network",
      "on",
      "--",
      process.execPath,
      "-e",
      "process.stdout.write(JSON.stringify(process.argv.slice(1)) + '\\n'); process.stdin.pipe(process.stdout); process.stderr.write('stderr-only'); process.exitCode = 23;",
      "a b",
      "$(touch should-not-run)",
      "",
      "--cwd",
      "unparsed",
    ],
    "stdin-input",
  );
  let prepared = false;
  const code = await runSandboxCommand(run.command, {
    ...processPlumbing,
    prepare: async (input) => {
      assert.equal(input.mode, "workspace-write");
      assert.equal(input.network, "on");
      assert.equal(input.enforcement, "seatbelt");
      assert.equal(input.workspaceRoot, realpathSync(process.cwd()));
      prepared = true;
      return processPlumbing.prepare();
    },
  });
  assert.equal(prepared, true);
  assert.equal(code, 23);
  assert.equal(
    run.stdout.text(),
    '["a b","$(touch should-not-run)","","--cwd","unparsed"]\nstdin-input',
  );
  assert.equal(run.stderr.text(), "stderr-only");
});

test("sandbox inherits the standard filtered environment and reports child signal exit", async () => {
  const run = context([
    "--",
    process.execPath,
    "-e",
    "process.stdout.write(JSON.stringify({secret: process.env.OPENAI_API_KEY, plain: process.env.ORVLET_FIXTURE, mode: process.env.ORVLET_COMMAND_SANDBOX}));",
  ]);
  run.command.env = {
    ...process.env,
    OPENAI_API_KEY: "synthetic-fixture",
    ORVLET_FIXTURE: "plain",
  };
  assert.equal(await runSandboxCommand(run.command, processPlumbing), 0);
  assert.deepEqual(JSON.parse(run.stdout.text()), { plain: "plain", mode: "read-only" });
  const signalled = context(["--", process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"]);
  assert.equal(await runSandboxCommand(signalled.command, processPlumbing), 143);
});

test("invalid cwd stops before sandbox preparation or command execution", async () => {
  const run = context(["--cwd", "/does-not-exist-orvlet-sandbox", "--", "ls"]);
  assert.equal(
    await runSandboxCommand(run.command, {
      ...processPlumbing,
      detect: async () => {
        throw new Error("must not detect");
      },
    }),
    1,
  );
  assert.match(run.stderr.text(), /Could not run sandbox command:/u);
  assert.doesNotMatch(run.stderr.text(), /must not detect/u);
});

test("CLI termination is forwarded to the command process group", async () => {
  const run = context([
    "--",
    process.execPath,
    "-e",
    "process.on('SIGTERM', () => { process.stdout.write('stopped'); process.exit(31); }); process.stdout.write('ready'); setInterval(() => {}, 1000);",
  ]);
  let output = "";
  run.command.stdout = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      if (chunk.toString().includes("ready")) process.emit("SIGTERM");
      callback();
    },
  });
  assert.equal(await runSandboxCommand(run.command, processPlumbing), 31);
  assert.equal(output, "readystopped");
});

test(
  "real macOS sandbox denies default writes and sockets, allows workspace writes, preserves argv and exit",
  {
    skip:
      process.env.ORVLET_TEST_REAL_SANDBOX !== "1"
        ? "set ORVLET_TEST_REAL_SANDBOX=1 on macOS"
        : process.platform !== "darwin",
  },
  async () => {
    const base = await mkdtemp(join(tmpdir(), "orvlet-cli-sandbox-real-"));
    try {
      const denied = context([
        "--cwd",
        base,
        "--",
        "/bin/sh",
        "-c",
        "printf blocked > blocked.txt",
      ]);
      assert.notEqual(await runSandboxCommand(denied.command), 0);
      assert.match(denied.stderr.text(), /Operation not permitted/u);
      await assert.rejects(stat(join(base, "blocked.txt")), { code: "ENOENT" });

      const allowed = context([
        "--cwd",
        base,
        "--mode",
        "workspace-write",
        "--",
        "/bin/sh",
        "-c",
        "printf allowed > allowed.txt; cat allowed.txt; printf child-error >&2; exit 19",
      ]);
      assert.equal(await runSandboxCommand(allowed.command), 19, allowed.stderr.text());
      assert.equal(await readFile(join(base, "allowed.txt"), "utf8"), "allowed");
      assert.equal(allowed.stdout.text(), "allowed");
      assert.equal(allowed.stderr.text(), "child-error");

      await mkdir(join(base, ".git", "hooks"), { recursive: true });
      await writeFile(join(base, ".git", "config"), "original");
      const protectedConfig = context([
        "--cwd",
        base,
        "--mode",
        "workspace-write",
        "--",
        "/bin/sh",
        "-c",
        "printf changed > .git/config",
      ]);
      assert.notEqual(await runSandboxCommand(protectedConfig.command), 0);
      assert.match(protectedConfig.stderr.text(), /Operation not permitted/u);
      assert.equal(await readFile(join(base, ".git", "config"), "utf8"), "original");

      const sockets = context([
        "--cwd",
        base,
        "--",
        process.execPath,
        "-e",
        "require('node:net').createServer().once('error', e => {process.stdout.write(e.code); process.exitCode = 7}).listen(0, '127.0.0.1')",
      ]);
      assert.equal(await runSandboxCommand(sockets.command), 7, sockets.stderr.text());
      assert.match(sockets.stdout.text(), /EPERM|EACCES/u);
      const networkOn = context([
        "--cwd",
        base,
        "--network",
        "on",
        "--",
        process.execPath,
        "-e",
        "const s = require('node:net').createServer(); s.listen(0, '127.0.0.1', () => { process.stdout.write('listening'); s.close(); });",
      ]);
      assert.equal(await runSandboxCommand(networkOn.command), 0, networkOn.stderr.text());
      assert.equal(networkOn.stdout.text(), "listening");

      const argv = context([
        "--cwd",
        base,
        "--",
        process.execPath,
        "-e",
        "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
        "a b",
        "$(false)",
        "",
        "--mode",
      ]);
      assert.equal(await runSandboxCommand(argv.command), 0, argv.stderr.text());
      assert.equal(argv.stdout.text(), '["a b","$(false)","","--mode"]');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
