// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/harness-run.rows2270.test.ts
// Rows 2270 (pinned verified download), 2272 (exec without engine), 2282 (reuse a running engine).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ensureOpenCode, ensurePi, HarnessInstallRefusal, PI_PIN_VERSION } from "../src/harness-install.ts";
import { PI_PACKAGE_LOCK } from "../src/harness-pi-lock.ts";
import { runHarnessExec, runHarnessSession } from "../src/harness-run.ts";

const sink = () => new PassThrough();

async function fakeHarness(dir: string): Promise<{ path: string; log: string }> {
  const path = join(dir, "fake-harness.sh");
  const log = join(dir, "fake-harness.log");
  await writeFile(path, `#!/bin/sh\n{ for a in "$@"; do printf 'ARG:%s\\n' "$a"; done; env | grep -E '^(PI_|XDG_|OPENCODE_|ORVLET_)' | sort | sed 's/^/ENV:/'; } > "${log}"\nexit 7\n`);
  await chmod(path, 0o755);
  return { path, log };
}

test("2272: exec runs the harness with Orvlet's folders, passes arguments unchanged and touches no engine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-exec-"));
  try {
    const fake = await fakeHarness(dir);
    let probed = false;
    const code = await runHarnessExec("pi", ["install", "@scope/some-plugin", "--flag", "a b"], {
      env: { PATH: process.env.PATH, ORVLET_DATA_BASE_DIR: dir },
      stdout: sink(), stderr: sink(), approve: async () => false,
      resolveBinary: async () => fake.path,
      probeEngine: async () => { probed = true; return true; },
    });
    assert.equal(code, 7);
    assert.equal(probed, false);
    const log = await readFile(fake.log, "utf8");
    assert.deepEqual(log.split("\n").filter((l) => l.startsWith("ARG:")), ["ARG:install", "ARG:@scope/some-plugin", "ARG:--flag", "ARG:a b"]);
    assert.match(log, /ENV:PI_CODING_AGENT_DIR=.*harnesses\/pi\/config/);
    assert.doesNotMatch(log, /OPENCODE_CONFIG_CONTENT|ORVLET_PI_API_KEY/);
    assert.ok((await stat(join(dir, ".orvlet", "agent-launchers", "harnesses", "pi", "config"))).isDirectory());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("2282: a launch reuses a running engine and leaves it running; with none running it starts nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-"));
  const hits: string[] = [];
  const engine = createServer((req, res) => { hits.push(req.url ?? ""); res.writeHead(200, { "content-type": "application/json" }); res.end('{"data":[]}'); });
  await new Promise<void>((r) => engine.listen(0, "127.0.0.1", r));
  const port = (engine.address() as { port: number }).port;
  try {
    const fake = await fakeHarness(dir);
    const deps = { env: { PATH: process.env.PATH, ORVLET_DATA_BASE_DIR: dir }, stdout: sink(), stderr: sink(), approve: async () => false, resolveBinary: async () => fake.path };
    const code = await runHarnessSession("opencode", { url: `http://127.0.0.1:${port}/v1`, model: "flint" }, deps);
    assert.equal(code, 7);
    assert.deepEqual(hits, ["/v1/models"]);
    assert.equal(engine.listening, true, "the engine keeps running after the harness quits");
    const after = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(after.status, 200);
    assert.match(await readFile(fake.log, "utf8"), /ENV:OPENCODE_CONFIG_CONTENT=.*"instructions"/);
    await rm(fake.log);
    const none = await runHarnessSession("opencode", { url: "http://127.0.0.1:9/v1", model: "flint" }, deps);
    assert.equal(none, 1);
    await assert.rejects(stat(fake.log), /ENOENT/);
  } finally {
    await new Promise((r) => engine.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeArchive(dir: string): Promise<{ bytes: Buffer; sha256: string }> {
  const src = join(dir, "src", "package", "bin");
  await mkdir(src, { recursive: true });
  await writeFile(join(src, "opencode"), "#!/bin/sh\necho opencode-pinned\n");
  execFileSync("/usr/bin/tar", ["-czf", join(dir, "a.tgz"), "-C", join(dir, "src"), "package"]);
  const bytes = await readFile(join(dir, "a.tgz"));
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

test("2270: OpenCode downloads only after approval, refuses a wrong sha256 and caches the verified build", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pin-"));
  try {
    const archive = await makeArchive(dir);
    const pin = { version: "9.9.9", url: "https://example.invalid/oc.tgz", bytes: archive.bytes.length, sha256: archive.sha256 };
    let fetches = 0;
    const fetchOk = (async () => { fetches += 1; return new Response(archive.bytes); }) as unknown as typeof fetch;
    const base = join(dir, "base");
    await assert.rejects(ensureOpenCode(base, { approve: async () => false, fetch: fetchOk }, pin), HarnessInstallRefusal);
    assert.equal(fetches, 0, "nothing downloaded without approval");
    const bad = { ...pin, sha256: "0".repeat(64) };
    await assert.rejects(ensureOpenCode(base, { approve: async () => true, fetch: fetchOk }, bad), /does not match the pinned SHA-256/);
    await assert.rejects(stat(join(base, "harness-bin", "opencode", "9.9.9", "opencode")), /ENOENT/);
    const binary = await ensureOpenCode(base, { approve: async () => true, fetch: fetchOk }, pin);
    assert.equal(execFileSync(binary).toString().trim(), "opencode-pinned");
    const before = fetches;
    await ensureOpenCode(base, { approve: async () => { throw new Error("no prompt expected"); }, fetch: fetchOk }, pin);
    assert.equal(fetches, before, "the verified build is reused");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("2270: Pi installs only the pinned version from the lockfile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pi-pin-"));
  try {
    const calls: string[][] = [];
    const run = async (file: string, args: string[], cwd: string) => {
      calls.push([file, ...args]);
      await mkdir(join(cwd, "node_modules", ".bin"), { recursive: true });
      await writeFile(join(cwd, "node_modules", ".bin", "pi"), "");
      return 0;
    };
    await assert.rejects(ensurePi(dir, { approve: async () => false, run }), HarnessInstallRefusal);
    assert.deepEqual(calls, []);
    const binary = await ensurePi(dir, { approve: async () => true, run });
    assert.deepEqual(calls, [["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"]]);
    const installDir = join(binary, "..", "..", "..");
    assert.equal(JSON.parse(await readFile(join(installDir, "package.json"), "utf8")).dependencies["@earendil-works/pi-coding-agent"], PI_PIN_VERSION);
    assert.equal(await readFile(join(installDir, "package-lock.json"), "utf8"), PI_PACKAGE_LOCK);
    assert.match(PI_PACKAGE_LOCK, /integrity/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
