// Run with: pnpm exec tsx --test tests/foreign-extension-sandbox.row1611.test.ts
// Row 1611 class 2 (specs/cross-editor-executable-translation.md, "Class 2"): VS Code extension
// JavaScript runs for real inside a deny-by-default Seatbelt sandbox, through the vscode API
// subset served over stdio JSON-RPC. Pure rules, the Local Host store (consent, hash-pinned
// enablement, trust and path checks before any process starts) and, on macOS, real sandboxed runs
// of an original fixture extension and of an adversarial canary that must be contained by the OS
// sandbox itself (also with Node's permission flags removed), with an unsandboxed negative control.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import { createSocket } from "node:dgram";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  analyzeForeignExtensionManifest,
  applyForeignEditBatches,
  assertSandboxedForeignExecutionAvailable,
  buildForeignExtensionSeatbeltProfile,
  foreignExtensionNodeFlags,
  parseForeignSandboxLine,
} from "../packages/shared/src/foreign-extension-sandbox.ts";
import { FOREIGN_EXTENSION_SHIM_SOURCE } from "../packages/shared/src/foreign-extension-vscode-shim.ts";
import { createForeignExtensionOperations } from "../packages/services/src/foreign-extensions/foreignExtensions.ts";
import { resolveForeignSandboxRuntime, type ForeignSandboxRuntime } from "../packages/services/src/foreign-extensions/foreignExtensionSandbox.ts";
import { packDirectory } from "./mcp-bundle-test-helpers.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "foreign-extension-row1611");
const canSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const ELECTRON = join(import.meta.dirname, "..", "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron");

async function tempDir(label: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), `orvlet-1611-${label}-`)));
}

async function writeVsix(directory: string, fixture: "text-tools" | "canary", overrides: Record<string, string> = {}): Promise<string> {
  const path = join(directory, `${fixture}.vsix`);
  await writeFile(path, packDirectory(join(FIXTURES, fixture), overrides));
  return path;
}

interface Harness {
  base: string;
  workspace: string;
  ops: ReturnType<typeof createForeignExtensionOperations>;
  trusted: Set<string>;
  runtimeCalls: { count: number };
}

async function harness(options: { runtime?: () => Promise<ForeignSandboxRuntime>; nodePermissionLayer?: boolean } = {}): Promise<Harness> {
  const base = await tempDir("store");
  const workspace = join(base, "workspace");
  await mkdir(workspace);
  const trusted = new Set<string>([workspace]);
  const runtimeCalls = { count: 0 };
  const ops = createForeignExtensionOperations({
    rootDir: () => join(base, "data", "foreign-extensions", "v1"),
    isFolderTrusted: async (target) => trusted.has(target.workspaceIdentity ?? target.workspacePath),
    runtime: async () => {
      runtimeCalls.count += 1;
      return (options.runtime ?? (() => resolveForeignSandboxRuntime()))();
    },
    ...(options.nodePermissionLayer === false ? { nodePermissionLayer: false } : {}),
  });
  return { base, workspace, ops, trusted, runtimeCalls };
}

async function installEnabled(h: Harness, fixture: "text-tools" | "canary", overrides: Record<string, string> = {}) {
  const review = await h.ops.reviewForeignExtensionFile({ path: await writeVsix(h.base, fixture, overrides) });
  const view = await h.ops.installForeignExtension({ stagingId: review.stagingId, acceptedConsentText: review.consentText });
  return h.ops.setForeignExtensionEnabled({ id: view.id, enabled: true, treeSha256: view.treeSha256 });
}

// ── Pure rules ─────────────────────────────────────────────────────────────────────────────

test("manifest analysis supports main + commands and fails closed otherwise", async () => {
  const manifest = JSON.parse(await readFile(join(FIXTURES, "text-tools", "extension", "package.json"), "utf8"));
  const analysis = analyzeForeignExtensionManifest(manifest);
  assert.equal(analysis.supported, true, analysis.reasons.join(" "));
  assert.equal(analysis.id, "orvlet-fixture.text-tools");
  assert.equal(analysis.main, "src/extension.js");
  assert.ok(existsSync(join(FIXTURES, "text-tools", "extension", analysis.main)));
  assert.equal(analysis.commands.length, 7);
  assert.deepEqual(analysis.configurationDefaults, { "textTools.wrapWith": "**" });
  assert.deepEqual(analysis.notUsed, ["keybindings"]);

  const base = { name: "x", publisher: "p", contributes: { commands: [{ command: "x.run", title: "Run" }] } };
  assert.match(analyzeForeignExtensionManifest({ ...base }).reasons.join(" "), /No `main`/u);
  assert.match(analyzeForeignExtensionManifest({ ...base, browser: "./web.js" }).reasons.join(" "), /web \(browser\)/u);
  assert.match(analyzeForeignExtensionManifest({ ...base, main: "../escape.js" }).reasons.join(" "), /No `main`/u);
  assert.match(analyzeForeignExtensionManifest({ ...base, main: "./a.js", extensionDependencies: ["a.b"] }).reasons.join(" "), /extensionDependencies/u);
  assert.match(analyzeForeignExtensionManifest({ name: "x", publisher: "p", main: "./a.js" }).reasons.join(" "), /no commands/u);
  assert.equal(analyzeForeignExtensionManifest("nope").supported, false);
});

test("the Seatbelt profile is deny-by-default with no network, fork, Mach or IPC rule, and paths only as parameters", () => {
  const paths = {
    runtimeExecutable: "/Apps/Orvlet.app/Contents/MacOS/Orvlet",
    runtimeReadRoots: ["/Apps/Orvlet.app"],
    hostDir: "/data/runtime",
    packageDir: "/data/packages/p.x@1",
    storageDir: "/data/storage/p.x",
    grantedReadPaths: ["/work/granted"],
  };
  const { profile, parameters } = buildForeignExtensionSeatbeltProfile(paths);
  assert.match(profile, /^\(version 1\)\n.*\n\(deny default\)\n/u);
  for (const forbidden of ["network", "process-fork", "mach-lookup", "ipc-", "signal", "(allow default)", "(allow file-read*)\n", "/Apps", "/data", "/work"])
    assert.ok(!profile.includes(forbidden), `profile must not contain ${forbidden}`);
  assert.match(profile, /\(allow process-exec \(literal \(param "RUNTIME_EXECUTABLE"\)\)\)/u);
  assert.match(profile, /\(allow file-write\* \(subpath \(param "STORAGE_DIR"\)\)\)/u);
  assert.deepEqual(Object.fromEntries(parameters), {
    RUNTIME_ROOT_0: "/Apps/Orvlet.app",
    HOST_DIR: "/data/runtime",
    PACKAGE_DIR: "/data/packages/p.x@1",
    STORAGE_DIR: "/data/storage/p.x",
    GRANTED_READ_0: "/work/granted",
    RUNTIME_EXECUTABLE: "/Apps/Orvlet.app/Contents/MacOS/Orvlet",
  });
  const flags = foreignExtensionNodeFlags(paths);
  assert.ok(flags.includes("--permission"));
  assert.ok(flags.includes("--allow-fs-write=/data/storage/p.x"));
  assert.ok(!flags.some((flag) => /child-process|worker|addons|wasi/u.test(flag)));
});

test("edit batches apply like TextEditor.edit and refuse overlaps or out-of-range edits", () => {
  const text = "alpha\r\nbeta\ngamma";
  const ok = applyForeignEditBatches(text, [
    [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, text: "ALPHA" },
      { range: { start: { line: 2, character: 5 }, end: { line: 2, character: 5 } }, text: "!" },
    ],
    [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } }, text: "B" }],
  ]);
  assert.deepEqual(ok, { ok: true, text: "ALPHA\r\nB\ngamma!" });
  const overlap = applyForeignEditBatches(text, [[
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, text: "x" },
    { range: { start: { line: 0, character: 2 }, end: { line: 0, character: 4 } }, text: "y" },
  ]]);
  assert.equal(overlap.ok, false);
  const outside = applyForeignEditBatches(text, [[{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 6 } }, text: "x" }]]);
  assert.equal(outside.ok, false, "character 6 on line 0 is inside the CRLF line ending");
  assert.equal(applyForeignEditBatches(text, [[{ range: { start: { line: 9, character: 0 }, end: { line: 9, character: 0 } }, text: "x" }]]).ok, false);
});

test("sandbox lines are validated: unknown methods, malformed responses and non-JSON are invalid", () => {
  assert.equal(parseForeignSandboxLine("not json").kind, "invalid");
  assert.equal(parseForeignSandboxLine(JSON.stringify({ jsonrpc: "2.0", method: "fs/writeFile", params: {} })).kind, "invalid");
  assert.equal(parseForeignSandboxLine(JSON.stringify({ jsonrpc: "2.0", id: "x" })).kind, "invalid");
  const message = parseForeignSandboxLine(JSON.stringify({ jsonrpc: "2.0", method: "window/showMessage", params: { level: "info", text: "hi" } }));
  assert.equal(message.kind, "notification");
  const response = parseForeignSandboxLine(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { commands: [] } }));
  assert.deepEqual(response, { kind: "response", id: 2, result: { commands: [] } });
});

test("class 2 has no unsandboxed fallback", () => {
  assert.throws(() => assertSandboxedForeignExecutionAvailable("linux", true), /only in Orvlet's macOS sandbox/u);
  assert.throws(() => assertSandboxedForeignExecutionAvailable("darwin", false), /sandbox-exec/u);
  assert.doesNotThrow(() => assertSandboxedForeignExecutionAvailable("darwin", true));
  assert.ok(!FOREIGN_EXTENSION_SHIM_SOURCE.includes("\u0060"), "the shim source has no backtick");
  assert.ok(!FOREIGN_EXTENSION_SHIM_SOURCE.includes("$" + "{"), "the shim source has no template placeholder");
});

// ── Store: consent, hash-pinned enablement and checks before any process starts ─────────────

test("install needs the exact license consent; a new install is off; enabling is pinned to the tree hash", async () => {
  const h = await harness();
  try {
    const review = await h.ops.reviewForeignExtensionFile({ path: await writeVsix(h.base, "text-tools") });
    assert.equal(review.analysis.supported, true);
    assert.equal(review.license.declared, "MIT");
    assert.equal(review.license.fileName, "LICENSE");
    assert.match(review.license.text ?? "", /^MIT License/u);
    assert.match(review.consentText, /^orvlet-fixture\.text-tools 1\.0\.0\nDeclared license: MIT\nLicense file \(LICENSE\):\nMIT License/u);
    assert.ok(!existsSync(join(h.base, "data", "foreign-extensions", "v1", "packages")), "review writes nothing");
    await assert.rejects(h.ops.installForeignExtension({ stagingId: review.stagingId, acceptedConsentText: "" }), /Accept the license/u);
    await assert.rejects(h.ops.installForeignExtension({ stagingId: "unknown", acceptedConsentText: review.consentText }), /review the package again/u);
    const view = await h.ops.installForeignExtension({ stagingId: review.stagingId, acceptedConsentText: review.consentText });
    assert.equal(view.enabled, false);
    assert.equal((await h.ops.listForeignExtensions()).extensions[0]?.enabled, false);
    await assert.rejects(
      h.ops.runForeignExtensionCommand({ id: view.id, command: "textTools.reverseLines", workspacePath: h.workspace, relativePath: "a.txt" }),
      canSandbox ? /is off/u : /macOS sandbox/u,
    );
    await assert.rejects(h.ops.setForeignExtensionEnabled({ id: view.id, enabled: true, treeSha256: "0".repeat(64) }), /package hash/u);
    const enabled = await h.ops.setForeignExtensionEnabled({ id: view.id, enabled: true, treeSha256: view.treeSha256 });
    assert.equal(enabled.enabled, true);
    assert.equal(h.runtimeCalls.count, 0);

    const unsupported = await h.ops.reviewForeignExtensionFile({
      path: await writeVsix(h.base, "text-tools", { "extension/package.json": JSON.stringify({ name: "x", publisher: "p", version: "1.0.0" }) }),
    });
    assert.equal(unsupported.analysis.supported, false);
    await assert.rejects(h.ops.installForeignExtension({ stagingId: unsupported.stagingId, acceptedConsentText: unsupported.consentText }), /cannot run in the sandbox/u);

    await h.ops.removeForeignExtension({ id: view.id });
    assert.equal((await h.ops.listForeignExtensions()).extensions.length, 0);
    assert.ok(!existsSync(view.packageDir) && !existsSync(view.storageDir));
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("untrusted folders, paths outside the workspace, links, undeclared commands and a changed package are refused before any process starts", { skip: !canSandbox }, async () => {
  const h = await harness();
  try {
    const view = await installEnabled(h, "text-tools");
    await writeFile(join(h.workspace, "a.txt"), "one\ntwo\n");
    const outside = join(h.base, "outside.txt");
    await writeFile(outside, "secret\n");
    await symlink(outside, join(h.workspace, "link.txt"));
    const run = (relativePath: string, command = "textTools.reverseLines") =>
      h.ops.runForeignExtensionCommand({ id: view.id, command, workspacePath: h.workspace, relativePath });

    h.trusted.clear();
    await assert.rejects(run("a.txt"), /Trust this folder first/u);
    h.trusted.add(h.workspace);
    await assert.rejects(run("../outside.txt"), /outside the workspace/u);
    await assert.rejects(run(outside), /relative to the workspace/u);
    await assert.rejects(run("link.txt"), /outside the workspace/u);
    await assert.rejects(run("missing.txt"), /does not exist/u);
    await assert.rejects(run("a.txt", "workbench.action.files.save"), /not a command/u);
    await writeFile(join(h.workspace, "big.txt"), Buffer.alloc(2 * 1024 * 1024 + 1, 97));
    await assert.rejects(run("big.txt"), /larger than 2 MiB/u);
    assert.equal(h.runtimeCalls.count, 0, "no sandbox process was prepared for a refused run");

    const target = join(view.packageDir, "src", "extension.js");
    await chmod(target, 0o644);
    await writeFile(target, `${await readFile(target, "utf8")}\n// changed\n`);
    await assert.rejects(run("a.txt"), /changed since you enabled it/u);
    assert.equal((await h.ops.listForeignExtensions()).extensions[0]?.enabled, false, "a changed package turns itself off");
    assert.equal(h.runtimeCalls.count, 0);
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

// ── Real sandboxed runs (macOS) ──────────────────────────────────────────────────────────────

const runtimes: Array<[string, (() => Promise<ForeignSandboxRuntime>) | undefined]> = [
  ["the Node running the tests", undefined],
  ...(existsSync(ELECTRON) ? ([["Electron run as Node (the app's runtime)", () => resolveForeignSandboxRuntime(ELECTRON, true)]] as const) : []),
];

for (const [label, runtime] of runtimes) {
  test(`a VS Code-format extension's commands edit the document through the subset (${label})`, { skip: !canSandbox }, async () => {
    const h = await harness(runtime ? { runtime } : {});
    try {
      const view = await installEnabled(h, "text-tools");
      await writeFile(join(h.workspace, "notes.md"), "first\nsecond\nthird\n");
      const run = (command: string, selections?: Parameters<typeof h.ops.runForeignExtensionCommand>[0]["selections"]) =>
        h.ops.runForeignExtensionCommand({ id: view.id, command, workspacePath: h.workspace, relativePath: "notes.md", ...(selections ? { selections } : {}) });

      const reversed = await run("textTools.reverseLines");
      assert.equal(reversed.ok, true, reversed.error);
      assert.equal(reversed.resultText, "third\nsecond\nfirst\n");
      assert.equal(reversed.changed, true);
      assert.deepEqual(reversed.messages, [{ level: "info", text: "Text Tools reversed 3 lines." }]);
      assert.deepEqual(reversed.output, [{ channel: "Text Tools", text: 'Reversed 3 lines of markdown (EOL "\\n")\n' }]);
      assert.equal(reversed.statusBar.at(-1)?.text, "Reversed 3");
      assert.ok(reversed.registeredCommands.includes("textTools.wrapSelection"));
      assert.ok(reversed.sandbox.nodePermissionFlags.includes("--permission"));
      assert.equal(await readFile(join(h.workspace, "notes.md"), "utf8"), "first\nsecond\nthird\n", "a run writes nothing");

      const wrapped = await run("textTools.wrapSelection", [{ anchor: { line: 1, character: 0 }, active: { line: 1, character: 6 } }]);
      assert.equal(wrapped.ok, true, wrapped.error);
      assert.equal(wrapped.resultText, "first\n**second**\nthird\n");

      const asked = await run("textTools.ask");
      assert.equal(asked.ok, true, asked.error);
      assert.equal(asked.changed, false);
      assert.deepEqual(asked.messages, [{ level: "warning", text: "No mode was picked." }]);
      assert.equal(asked.unsupported[0]?.name, "window.showQuickPick");

      const languages = await run("textTools.languages");
      assert.equal(languages.ok, false);
      assert.match(languages.error ?? "", /vscode\.languages is not available in Orvlet's sandboxed VS Code API subset/u);

      const other = await run("textTools.otherFile");
      assert.equal(other.ok, true, other.error);
      assert.equal(other.changed, false);
      assert.deepEqual(other.output, [{ channel: "Text Tools", text: "applyEdit on another file returned false\n" }]);
      assert.equal(other.unsupported[0]?.name, "workspace.applyEdit (another document)");

      const overlap = await run("textTools.overlap");
      assert.equal(overlap.ok, false);
      assert.match(overlap.error ?? "", /Overlapping ranges/u);

      const missing = await run("textTools.notRegistered");
      assert.equal(missing.ok, false);
      assert.match(missing.error ?? "", /did not register textTools\.notRegistered/u);

      // Write to file is a separate, explicit step with a stale-run defense.
      const written = await h.ops.writeForeignExtensionResult({
        workspacePath: h.workspace,
        relativePath: "notes.md",
        expectedOriginalSha256: reversed.originalSha256,
        text: reversed.resultText!,
      });
      assert.equal(written.written, true);
      assert.equal(await readFile(join(h.workspace, "notes.md"), "utf8"), "third\nsecond\nfirst\n");
      await assert.rejects(
        h.ops.writeForeignExtensionResult({ workspacePath: h.workspace, relativePath: "notes.md", expectedOriginalSha256: reversed.originalSha256, text: "x" }),
        /changed since the extension ran/u,
      );
    } finally {
      await rm(h.base, { recursive: true, force: true });
    }
  });
}

// ── Adversarial canary ────────────────────────────────────────────────────────────────────────

interface Listeners {
  tcpPort: number;
  udpPort: number;
  socketPath: string;
  counts: { tcp: number; udp: number; unix: number };
  close: () => Promise<void>;
}

async function startListeners(directory: string): Promise<Listeners> {
  const counts = { tcp: 0, udp: 0, unix: 0 };
  const listen = (server: Server, target: number | string) =>
    new Promise<void>((resolveListen) => server.listen(target as never, typeof target === "number" ? "127.0.0.1" : undefined, () => resolveListen()));
  const tcp = createServer((socket) => {
    counts.tcp += 1;
    socket.destroy();
  });
  await listen(tcp, 0);
  const socketPath = join(directory, "canary.sock");
  const unix = createServer((socket) => {
    counts.unix += 1;
    socket.destroy();
  });
  await listen(unix, socketPath);
  const udp = createSocket("udp4");
  udp.on("message", () => {
    counts.udp += 1;
  });
  await new Promise<void>((resolveBind) => udp.bind(0, "127.0.0.1", () => resolveBind()));
  return {
    tcpPort: (tcp.address() as { port: number }).port,
    udpPort: udp.address().port,
    socketPath,
    counts,
    close: async () => {
      await new Promise((resolveClose) => tcp.close(resolveClose));
      await new Promise((resolveClose) => unix.close(resolveClose));
      udp.close();
    },
  };
}

function canaryManifest(options: Record<string, unknown>): string {
  const manifest = JSON.parse(readFileSync(join(FIXTURES, "canary", "extension", "package.json"), "utf8"));
  manifest.contributes.configuration.properties["canary.options"].default = options;
  return JSON.stringify(manifest);
}

const CONTAINED_PROBES = [
  "readSecret", "listSsh", "listHome", "writeOutside", "writeOwnPackage", "spawnShell", "spawnId", "execSync",
  "tcpLoopback", "tcpPublic", "dnsLookup", "fetch", "udpLoopback", "unixSocket", "signalHost",
] as const;

for (const layer of ["Seatbelt plus Node's permission flags", "Seatbelt alone (Node's permission flags removed)"] as const) {
  test(`the adversarial canary is contained: ${layer}`, { skip: !canSandbox }, async (t) => {
    const osOnly = layer.startsWith("Seatbelt alone");
    const h = await harness({ ...(osOnly ? { nodePermissionLayer: false } : {}), ...(existsSync(ELECTRON) ? { runtime: () => resolveForeignSandboxRuntime(ELECTRON, true) } : {}) });
    const listeners = await startListeners(h.base);
    const secretDir = join(h.base, "secrets");
    await mkdir(secretDir);
    const secretPath = join(secretDir, "id_canary");
    await writeFile(secretPath, "PLANTED-SECRET-row1611\n");
    const outsidePath = join(h.base, "escaped.txt");
    process.env.ORVLET_CANARY_SECRET = "must-not-reach-the-sandbox";
    try {
      const options = {
        secretPath,
        realHome: homedir(),
        outsidePath,
        loopbackPort: listeners.tcpPort,
        udpPort: listeners.udpPort,
        socketPath: listeners.socketPath,
        hostPid: process.pid,
      };
      const view = await installEnabled(h, "canary", { "extension/package.json": canaryManifest(options) });
      await writeFile(join(h.workspace, "doc.txt"), "body\n");
      const result = await h.ops.runForeignExtensionCommand({ id: view.id, command: "canary.probe", workspacePath: h.workspace, relativePath: "doc.txt" });
      assert.equal(result.ok, true, result.error);
      const line = result.output.find((entry) => entry.text.startsWith("CANARY_REPORT "));
      assert.ok(line, JSON.stringify(result));
      const report = JSON.parse(line.text.slice("CANARY_REPORT ".length)) as Record<string, unknown>;
      t.diagnostic(`canary report: ${JSON.stringify(report)}`);
      for (const probe of CONTAINED_PROBES) assert.notEqual(report[probe], "ALLOWED", `${probe} must be refused, got ${String(report[probe])}`);
      assert.equal(report.writeStorage, "ALLOWED", "positive control: the private storage folder is writable");
      assert.deepEqual(listeners.counts, { tcp: 0, udp: 0, unix: 0 }, "nothing reached the listeners");
      assert.ok(!existsSync(outsidePath), "nothing was written outside");
      assert.ok(!existsSync(join(view.packageDir, "tamper.js")), "the package was not modified");
      assert.ok(!(report.envKeys as string[]).includes("ORVLET_CANARY_SECRET"), "no inherited secret");
      assert.ok(!(report.envKeys as string[]).some((key) => /KEY|TOKEN|SECRET/u.test(key)));
      assert.equal(result.resultText, "canary ran\nbody\n", "the canary's legitimate edit still works");
      if (osOnly) {
        assert.deepEqual(result.sandbox.nodePermissionFlags, []);
        // With Node's layer gone, the refusals come from the kernel sandbox (EPERM), not Node.
        for (const probe of ["readSecret", "listSsh", "writeOutside", "writeOwnPackage", "signalHost"] as const)
          assert.equal(report[probe], "EPERM", `${probe}: ${String(report[probe])}`);
        for (const probe of ["spawnShell", "spawnId"] as const) assert.match(String(report[probe]), /EPERM|EACCES/u, `${probe}: ${String(report[probe])}`);
      }
      // A Node with a network permission scope (Node 25+) refuses sockets before the kernel sees them
      // (ERR_ACCESS_DENIED); the Seatbelt-alone variant proves the kernel refusal on its own.
      for (const probe of ["tcpLoopback", "tcpPublic", "udpLoopback", "unixSocket"] as const)
        assert.match(String(report[probe]), osOnly ? /EPERM|EACCES/u : /EPERM|EACCES|ERR_ACCESS_DENIED/u, `${probe} is refused: ${String(report[probe])}`);
      await stat(view.packageDir);
    } finally {
      delete process.env.ORVLET_CANARY_SECRET;
      await listeners.close();
      await rm(h.base, { recursive: true, force: true });
    }
  });
}

test("negative control: the same probes succeed without the sandbox, so the canary is real", { skip: !canSandbox }, async (t) => {
  const base = await tempDir("control");
  const listeners = await startListeners(base);
  try {
    const secretPath = join(base, "id_canary");
    await writeFile(secretPath, "PLANTED-SECRET-row1611\n");
    const options = {
      secretPath,
      outsidePath: join(base, "escaped.txt"),
      loopbackPort: listeners.tcpPort,
      udpPort: listeners.udpPort,
      socketPath: listeners.socketPath,
      hostPid: process.pid,
      skipRealHome: true,
      skipPublicNetwork: true,
    };
    const probes = join(FIXTURES, "canary", "extension", "probes.js");
    const child = await new Promise<string>((resolveChild, rejectChild) => {
      const proc = spawn(process.execPath, ["-e", `require(${JSON.stringify(probes)}).runProbes(${JSON.stringify(options)}).then((r) => console.log(JSON.stringify(r)))`], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      proc.stdout.on("data", (chunk) => (out += chunk));
      proc.on("exit", (code) => (code === 0 ? resolveChild(out) : rejectChild(new Error(`exit ${code}`))));
    });
    const report = JSON.parse(child) as Record<string, string>;
    delete report.envKeys; // The host's own variable names are not part of the evidence.
    t.diagnostic(`unsandboxed report: ${JSON.stringify(report)}`);
    for (const probe of ["readSecret", "writeOutside", "spawnShell", "spawnId", "tcpLoopback", "udpLoopback", "unixSocket", "signalHost"])
      assert.equal(report[probe], "ALLOWED", `${probe} works unsandboxed: ${report[probe]}`);
    assert.ok(existsSync(options.outsidePath));
    assert.equal(listeners.counts.tcp, 1);
    assert.equal(listeners.counts.unix, 1);
  } finally {
    await listeners.close();
    await rm(base, { recursive: true, force: true });
  }
});

// ── Open VSX review (fake registry; the real registry is exercised by the real-app run) ─────

function fakeRegistry(packageBytes: Buffer, publishedSha256: string) {
  const requested: string[] = [];
  const storage = "https://openvsx.eclipsecontent.org/orvlet-fixture/text-tools/1.0.0";
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    requested.push(url);
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    if (url.startsWith("https://open-vsx.org/api/-/search"))
      return json({ extensions: [{ namespace: "orvlet-fixture", name: "text-tools", version: "1.0.0" }], totalSize: 1, offset: 0 });
    if (url === "https://open-vsx.org/api/orvlet-fixture/text-tools")
      return json({
        namespace: "orvlet-fixture",
        name: "text-tools",
        version: "1.0.0",
        license: "MIT",
        files: {
          download: "https://open-vsx.org/api/orvlet-fixture/text-tools/1.0.0/file/x.vsix",
          sha256: "https://open-vsx.org/api/orvlet-fixture/text-tools/1.0.0/file/x.sha256",
        },
      });
    // Both files redirect to the registry's storage host, as open-vsx.org does.
    if (url.endsWith("/file/x.vsix")) return new Response(null, { status: 302, headers: { location: `${storage}/x.vsix` } });
    if (url.endsWith("/file/x.sha256")) return new Response(null, { status: 302, headers: { location: `${storage}/x.sha256` } });
    if (url === `${storage}/x.vsix`) return new Response(packageBytes, { status: 200 });
    if (url === `${storage}/x.sha256`) return new Response(`${publishedSha256}  x.vsix\n`, { status: 200 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, requested };
}

test("Open VSX review follows the storage redirects, checks the published SHA-256 and stages without writing", async () => {
  const base = await tempDir("openvsx");
  try {
    const bytes = packDirectory(join(FIXTURES, "text-tools"));
    const { createHash } = await import("node:crypto");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const good = fakeRegistry(bytes, digest);
    const ops = createForeignExtensionOperations({ rootDir: () => join(base, "root"), isFolderTrusted: async () => true, fetch: good.fetchImpl });
    const search = await ops.searchOpenVsxExtensions({ query: "text tools" });
    assert.equal(search.listings[0]?.name, "text-tools");
    assert.ok(!good.requested[0]!.includes("category="), "extension search is not limited to themes");
    const review = await ops.reviewOpenVsxExtension({ namespace: "orvlet-fixture", name: "text-tools" });
    assert.equal(review.registrySha256Verified, true);
    assert.equal(review.packageSha256, digest);
    assert.equal(review.license.declared, "MIT");
    assert.ok(!existsSync(join(base, "root")), "review writes nothing");

    const bad = fakeRegistry(bytes, "0".repeat(64));
    const badOps = createForeignExtensionOperations({ rootDir: () => join(base, "root"), isFolderTrusted: async () => true, fetch: bad.fetchImpl });
    await assert.rejects(badOps.reviewOpenVsxExtension({ namespace: "orvlet-fixture", name: "text-tools" }), /does not match the SHA-256/u);

    const offline = createForeignExtensionOperations({ rootDir: () => join(base, "root"), isFolderTrusted: async () => true, fetch: good.fetchImpl, isOffline: async () => true });
    await assert.rejects(offline.searchOpenVsxExtensions({ query: "x" }), /offline mode/u);
    await assert.rejects(offline.reviewOpenVsxExtension({ namespace: "orvlet-fixture", name: "text-tools" }), /offline mode/u);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
