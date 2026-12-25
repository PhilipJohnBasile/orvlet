// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/agent-discovery.test.ts (from the repository root).
// Agent discovery without `command` (specs/headless-server.md, "Agent discovery"): ORVLET_CLI, then
// an executable `orvlet` on PATH, then on macOS the agent bundled with an installed desktop app run
// by the app's helper as Node, then plain `orvlet`. Temporary files stand in for the PATH entry and
// the app bundles; no real agent is started.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { OrvletAcpClient, resolveOrvletCommand } from "../src/index.ts";

let dir: string;

async function file(path: string, content: string, mode = 0o644) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  await chmod(path, mode);
}

const HELPER = ["Contents", "Frameworks", "Orvlet Helper.app", "Contents", "MacOS", "Orvlet Helper"];
const AGENT = ["Contents", "Resources", "orvlet", "orvlet.cjs"];

async function fakeApp(name: string, parts: { helper?: boolean; agent?: boolean; helperMode?: number }) {
  const app = join(dir, name, "Orvlet.app");
  if (parts.helper) await file(join(app, ...HELPER), "#!/bin/sh\n", parts.helperMode ?? 0o755);
  if (parts.agent) await file(join(app, ...AGENT), "// agent\n");
  await mkdir(app, { recursive: true });
  return app;
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-sdk-discovery-"));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("ORVLET_CLI wins: a .cjs path runs with this Node, anything else runs directly", async () => {
  const bin = join(dir, "path-bin");
  await file(join(bin, "orvlet"), "#!/bin/sh\n", 0o755);
  assert.deepEqual(await resolveOrvletCommand({ ORVLET_CLI: " /opt/orvlet/orvlet.cjs ", PATH: bin }), {
    command: [process.execPath, "/opt/orvlet/orvlet.cjs"],
    source: "ORVLET_CLI",
  });
  assert.deepEqual(await resolveOrvletCommand({ ORVLET_CLI: "/usr/local/bin/orvlet-dev", PATH: bin }), {
    command: ["/usr/local/bin/orvlet-dev"],
    source: "ORVLET_CLI",
  });
});

test("an executable orvlet on PATH comes next; directories, non-executables and relative entries are skipped", async () => {
  const notExecutable = join(dir, "not-exec");
  await file(join(notExecutable, "orvlet"), "#!/bin/sh\n", 0o644);
  const directory = join(dir, "is-dir");
  await mkdir(join(directory, "orvlet"), { recursive: true });
  const relative = "relative-bin";
  const good = join(dir, "good-bin");
  await file(join(good, "orvlet"), "#!/bin/sh\n", 0o755);
  const app = await fakeApp("app-full-1", { helper: true, agent: true });
  const resolved = await resolveOrvletCommand(
    { PATH: [notExecutable, directory, relative, "", good].join(":") },
    { platform: "darwin", desktopApps: [app] },
  );
  assert.deepEqual(resolved, { command: [join(good, "orvlet")], source: "PATH" });
});

test("on macOS the first complete installed app runs its bundled agent through its helper as Node", async () => {
  const missing = join(dir, "nowhere", "Orvlet.app");
  const helperOnly = await fakeApp("app-helper-only", { helper: true });
  const agentOnly = await fakeApp("app-agent-only", { agent: true });
  const helperNotExecutable = await fakeApp("app-helper-644", { helper: true, agent: true, helperMode: 0o644 });
  const full = await fakeApp("app-full-2", { helper: true, agent: true });
  const later = await fakeApp("app-full-3", { helper: true, agent: true });
  const resolved = await resolveOrvletCommand(
    { PATH: join(dir, "empty-bin") },
    { platform: "darwin", desktopApps: [missing, helperOnly, agentOnly, helperNotExecutable, full, later] },
  );
  assert.deepEqual(resolved, {
    command: [join(full, ...HELPER), join(full, ...AGENT)],
    env: { ELECTRON_RUN_AS_NODE: "1" },
    source: "desktop-app",
  });
});

test("the default app locations are /Applications, then $HOME/Applications", async () => {
  const home = join(dir, "home");
  const homeApp = join(home, "Applications", "Orvlet.app");
  await file(join(homeApp, ...HELPER), "#!/bin/sh\n", 0o755);
  await file(join(homeApp, ...AGENT), "// agent\n");
  const system = "/Applications/Orvlet.app";
  const systemComplete = existsSync(join(system, ...HELPER)) && existsSync(join(system, ...AGENT));
  const expectedApp = systemComplete ? system : homeApp;
  const resolved = await resolveOrvletCommand({ PATH: "", HOME: home }, { platform: "darwin" });
  assert.equal(resolved.source, "desktop-app");
  assert.deepEqual(resolved.command, [join(expectedApp, ...HELPER), join(expectedApp, ...AGENT)]);
});

test("off macOS, and with nothing installed, the default is plain orvlet", async () => {
  const app = await fakeApp("app-full-4", { helper: true, agent: true });
  assert.deepEqual(await resolveOrvletCommand({ PATH: join(dir, "empty-bin") }, { platform: "linux", desktopApps: [app] }), {
    command: ["orvlet"],
    source: "default",
  });
  assert.deepEqual(await resolveOrvletCommand({ PATH: join(dir, "empty-bin") }, { platform: "darwin", desktopApps: [] }), {
    command: ["orvlet"],
    source: "default",
  });
});

test("start() without command uses the discovered agent and the given environment", { timeout: 15_000 }, async () => {
  const bin = join(dir, "start-bin");
  const receipt = join(dir, "start-receipt.json");
  const agent = join(dir, "stub-agent.mjs");
  await file(
    agent,
    [
      'import { createInterface } from "node:readline";',
      'import { writeFileSync } from "node:fs";',
      'writeFileSync(process.env.RECEIPT, JSON.stringify({ args: process.argv.slice(2), marker: process.env.MARKER }));',
      'const input = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'for await (const line of input) {',
      '  const message = JSON.parse(line);',
      '  if (message.method === "initialize") process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } })}\\n`);',
      '}',
    ].join("\n"),
  );
  await file(join(bin, "orvlet"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(agent)} "$@"\n`, 0o755);
  const client = await OrvletAcpClient.start({ env: { PATH: `${bin}:/usr/bin:/bin`, RECEIPT: receipt, MARKER: "given-env" } });
  await client.close();
  assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), { args: ["acp"], marker: "given-env" });
});
