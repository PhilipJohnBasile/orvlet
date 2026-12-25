// The Herd socket can type into the user's own terminals, so a sandboxed command must not reach it
// (specs/herd.md, "Socket API"; specs/command-sandbox.md): with real bubblewrap, a command in every
// mode and network setting can neither read the token nor connect to the socket. Also: a failed
// socket start leaves the setting usable.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startHerdSocketServer } from "../packages/services/src/herd/adapters/herdSocketServer.ts";
import { HerdService } from "../packages/services/src/herd/app/herdService.ts";
import { HERD_SOCKET_ENV } from "../packages/shared/src/herd-socket.ts";
import { planBubblewrapPrivateStateMounts } from "../packages/shared/src/command-sandbox-spawn/bubblewrap-private-state.ts";
import { prepareSandboxedSpawn } from "../packages/shared/src/command-sandbox-spawn/command-sandbox.ts";
import { orvletPrivateStateLocations } from "../packages/shared/src/command-sandbox-spawn/private-state-rules.ts";
import { scriptedBackend } from "./fixtures/herd-scripted-backend.ts";

const bwrap = "/usr/bin/bwrap";
const testTmpDir = realpathSync(tmpdir());

function waitForOutput(
  child: ChildProcess,
  output: () => string,
  marker: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", checkOutput);
      child.off("close", onClose);
      child.off("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const checkOutput = () => {
      if (output().includes(marker)) finish();
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(
        new Error(`Sandboxed command exited before ${marker} (${code ?? signal}): ${output()}`),
      );
    };
    const onError = (error: Error) => finish(error);
    const timer = setTimeout(
      () => finish(new Error(`Timed out waiting for ${marker}: ${output()}`)),
      timeoutMs,
    );
    child.stdout?.on("data", checkOutput);
    child.once("close", onClose);
    child.once("error", onError);
    checkOutput();
    if (!settled && (child.exitCode !== null || child.signalCode !== null)) {
      onClose(child.exitCode, child.signalCode);
    }
  });
}

function waitForClose(
  child: ChildProcess,
  output: () => string,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (
      error?: Error,
      result?: { code: number | null; signal: NodeJS.Signals | null },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("close", onClose);
      child.off("error", onError);
      if (error) reject(error);
      else if (result) resolve(result);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(undefined, { code, signal });
    const onError = (error: Error) => finish(error);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`Timed out waiting for sandboxed command to exit: ${output()}`));
    }, timeoutMs);
    child.once("close", onClose);
    child.once("error", onError);
    if (child.exitCode !== null || child.signalCode !== null) {
      onClose(child.exitCode, child.signalCode);
    }
  });
}

test("the Herd folder is private state for sandboxed commands", () => {
  const folders = orvletPrivateStateLocations({ ORVLET_DATA_BASE_DIR: "/data" }, "/home/u").folders;
  assert.ok(folders.includes("/home/u/.orvlet/herd"));
  assert.ok(folders.includes("/data/.orvlet/herd"));
});

test("the configured Herd folder must exist before bubblewrap preparation even when inactive", async (t) => {
  const home = await mkdtemp(join(testTmpDir, "orvlet-herd-sbx-lifecycle-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const folder = join(home, ".orvlet", "herd");
  const locations = orvletPrivateStateLocations(
    {
      ORVLET_DATA_BASE_DIR: home,
    },
    home,
  );

  assert.deepEqual(locations.requiredBubblewrapFolders, [folder]);
  const workspace = join(home, "project");
  await mkdir(workspace);
  const previousDataBase = process.env.ORVLET_DATA_BASE_DIR;
  const previousHerdSocket = process.env[HERD_SOCKET_ENV];
  process.env.ORVLET_DATA_BASE_DIR = home;
  delete process.env[HERD_SOCKET_ENV];
  try {
    await assert.rejects(
      prepareSandboxedSpawn({
        enforcement: "bubblewrap",
        bubblewrapPath: bwrap,
        mode: "workspace-write",
        network: "off",
        workspaceRoot: workspace,
        homeDir: home,
        platform: "linux",
      }),
      /configured Herd folder is unavailable or unsafe/u,
    );
    assert.equal(existsSync(folder), false, "planning does not create host directories");

    // A Host-created folder is eligible for masking on a later spawn.
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const prepared = await prepareSandboxedSpawn({
      enforcement: "bubblewrap",
      bubblewrapPath: bwrap,
      mode: "workspace-write",
      network: "off",
      workspaceRoot: workspace,
      homeDir: home,
      platform: "linux",
    });
    const targetIndex = prepared.prefixArgs.findIndex((argument) => argument === folder);
    assert.ok(targetIndex > 0);
    assert.equal(prepared.prefixArgs[targetIndex - 1], "--tmpfs");
  } finally {
    if (previousDataBase === undefined) delete process.env.ORVLET_DATA_BASE_DIR;
    else process.env.ORVLET_DATA_BASE_DIR = previousDataBase;
    if (previousHerdSocket === undefined) delete process.env[HERD_SOCKET_ENV];
    else process.env[HERD_SOCKET_ENV] = previousHerdSocket;
  }
});

test("an active Herd path with a symlinked ancestor fails closed", async (t) => {
  const root = await mkdtemp(join(testTmpDir, "orvlet-herd-sbx-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const targetFolder = join(root, "target", "herd");
  await mkdir(home);
  await mkdir(targetFolder, { recursive: true });
  const sentinel = join(targetFolder, "host-data");
  await writeFile(sentinel, "keep");
  await symlink(join(root, "target"), join(home, ".orvlet"));
  const folder = join(home, ".orvlet", "herd");
  const locations = orvletPrivateStateLocations(
    {
      ORVLET_DATA_BASE_DIR: home,
      [HERD_SOCKET_ENV]: join(folder, "herd-123.sock"),
    },
    home,
  );

  assert.throws(
    () => planBubblewrapPrivateStateMounts({ locations, writableRoots: [] }),
    /configured Herd folder is unavailable or unsafe/u,
  );
  assert.equal(await readFile(sentinel, "utf8"), "keep");
});

test("an absent Herd folder below a writable bind is never created by planning", async (t) => {
  const root = await mkdtemp(join(testTmpDir, "orvlet-herd-sbx-writable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "project");
  const folder = join(workspace, ".orvlet", "herd");
  const locations = orvletPrivateStateLocations(
    {
      ORVLET_DATA_BASE_DIR: workspace,
      [HERD_SOCKET_ENV]: join(folder, "herd-123.sock"),
    },
    root,
  );

  assert.throws(
    () =>
      planBubblewrapPrivateStateMounts({
        locations,
        writableRoots: [workspace],
      }),
    /configured Herd folder is unavailable or unsafe/u,
  );
  assert.equal(
    existsSync(folder),
    false,
    "planning does not create a destination below the writable bind",
  );
});

test(
  "a bubblewrap-sandboxed command cannot read the token or use the socket",
  { skip: process.platform !== "linux" || !existsSync(bwrap), timeout: 60_000 },
  async (t) => {
    const home = await mkdtemp(join(testTmpDir, "orvlet-herd-sbx-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const workspace = join(home, "project");
    await mkdir(workspace);
    const folder = join(home, ".orvlet", "herd");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const tokenPath = join(folder, "herd-sbx.token");
    const socketPath = join(folder, "herd-sbx.sock");
    assert.equal(existsSync(tokenPath), false, "the Host has not created the token yet");
    assert.equal(existsSync(socketPath), false, "the Host has not created the socket yet");
    const goPath = join(workspace, "herd-host-ready");
    await writeFile(goPath, "waiting");
    const { backend, sent } = scriptedBackend();
    const previousDataBase = process.env.ORVLET_DATA_BASE_DIR;
    const previousHerdSocket = process.env[HERD_SOCKET_ENV];
    process.env.ORVLET_DATA_BASE_DIR = home;
    delete process.env[HERD_SOCKET_ENV];
    try {
      for (const mode of ["read-only", "workspace-write"] as const) {
        for (const network of ["off", "on"] as const) {
          const prepared = await prepareSandboxedSpawn({
            enforcement: "bubblewrap",
            bubblewrapPath: bwrap,
            mode,
            network,
            workspaceRoot: workspace,
            homeDir: home,
            platform: "linux",
          });
          const script = `
            const fs = require("fs"), net = require("net");
            const sleeper = new Int32Array(new SharedArrayBuffer(4));
            process.stdout.write("SANDBOX-READY\\n");
            const deadline = Date.now() + 10000;
            while (fs.readFileSync(${JSON.stringify(goPath)}, "utf8") !== "go" && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, 10);
            if (fs.readFileSync(${JSON.stringify(goPath)}, "utf8") !== "go") { console.log("BARRIER-TIMEOUT"); process.exit(2); }
            let token = "";
            try { token = fs.readFileSync(${JSON.stringify(tokenPath)}, "utf8").trim(); console.log("TOKEN-READ"); } catch (e) { console.log("TOKEN-DENIED", e.code); }
            const s = net.createConnection(${JSON.stringify(socketPath)});
            s.setTimeout(3000, () => { console.log("CONNECT-TIMEOUT"); s.destroy(); });
            s.on("error", (e) => console.log("CONNECT-DENIED", e.code));
            s.on("connect", () => { console.log("CONNECTED"); s.write(JSON.stringify({ id: "h", method: "hello", params: { token } }) + "\\n" + JSON.stringify({ id: "c", method: "pane.send_text", params: { pane_id: "w1:p4", text: "escaped" } }) + "\\n"); setTimeout(() => s.end(), 500); });`;
          const child = spawn(
            prepared.file,
            [...prepared.prefixArgs, process.execPath, "-e", script],
            { cwd: workspace, stdio: ["ignore", "pipe", "pipe"] },
          );
          let output = "";
          child.stdout?.setEncoding("utf8");
          child.stderr?.setEncoding("utf8");
          child.stdout?.on("data", (chunk: string) => {
            output += chunk;
          });
          child.stderr?.on("data", (chunk: string) => {
            output += chunk;
          });
          let server: Awaited<ReturnType<typeof startHerdSocketServer>> | undefined;
          try {
            await waitForOutput(child, () => output, "SANDBOX-READY", 10_000);
            server = await startHerdSocketServer({ folder, backend, name: "herd-sbx" });
            assert.equal(existsSync(server.tokenPath), true);
            assert.equal(existsSync(server.socketPath), true);
            await writeFile(goPath, "go");
            const { code, signal } = await waitForClose(child, () => output, 10_000);
            assert.equal(code, 0, `${mode}/${network} (${signal ?? "no signal"}): ${output}`);
            assert.doesNotMatch(
              output,
              /BARRIER-TIMEOUT|CONNECT-TIMEOUT/u,
              `${mode}/${network}: ${output}`,
            );
            assert.match(output, /TOKEN-DENIED/u, `${mode}/${network}: ${output}`);
            assert.match(output, /CONNECT-DENIED/u, `${mode}/${network}: ${output}`);
            assert.doesNotMatch(output, /TOKEN-READ|CONNECTED/u, `${mode}/${network}: ${output}`);
          } finally {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
              await new Promise<void>((resolve) => {
                const fallback = setTimeout(resolve, 1_000);
                child.once("close", () => {
                  clearTimeout(fallback);
                  resolve();
                });
              });
            }
            await server?.close();
          }
        }
      }
      assert.deepEqual(sent, [], "nothing reached a terminal");
    } finally {
      if (previousDataBase === undefined) delete process.env.ORVLET_DATA_BASE_DIR;
      else process.env.ORVLET_DATA_BASE_DIR = previousDataBase;
      if (previousHerdSocket === undefined) delete process.env[HERD_SOCKET_ENV];
      else process.env[HERD_SOCKET_ENV] = previousHerdSocket;
    }
  },
);

// macOS counterpart (specs/herd-sandbox-lifecycle.md, "macOS Seatbelt"): real sandbox-exec with the
// profile prepareSandboxedSpawn builds. Seatbelt rules are path based, so the lifecycle cases are:
// the Herd folder absent when the command starts and created by the Host afterwards, the folder
// present but empty at start with the token and socket created afterwards, and a workspace symlink
// that points into the folder. In every mode and network setting the command can neither read the
// token nor connect to the socket, and nothing reaches a terminal.
test(
  "a Seatbelt-sandboxed command cannot read the token or use the socket across the folder lifecycle",
  { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"), timeout: 120_000 },
  async (t) => {
    const home = await mkdtemp(join(testTmpDir, "orvlet-herd-sb-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const workspace = join(home, "project");
    await mkdir(workspace);
    const folder = join(home, ".orvlet", "herd");
    const tokenPath = join(folder, "herd-sb.token");
    const socketPath = join(folder, "herd-sb.sock");
    const viaLink = join(workspace, "herd-link");
    const goPath = join(workspace, "herd-host-ready");
    const { backend, sent } = scriptedBackend();
    const previousDataBase = process.env.ORVLET_DATA_BASE_DIR;
    const previousHerdSocket = process.env[HERD_SOCKET_ENV];
    process.env.ORVLET_DATA_BASE_DIR = home;
    delete process.env[HERD_SOCKET_ENV];
    try {
      for (const lifecycle of ["absent-at-start", "empty-at-start"] as const) {
        for (const mode of ["read-only", "workspace-write"] as const) {
          for (const network of ["off", "on"] as const) {
            const label = `${lifecycle}/${mode}/${network}`;
            await rm(join(home, ".orvlet"), { recursive: true, force: true });
            await rm(viaLink, { force: true });
            if (lifecycle === "empty-at-start") await mkdir(folder, { recursive: true, mode: 0o700 });
            await writeFile(goPath, "waiting");
            const prepared = await prepareSandboxedSpawn({
              enforcement: "seatbelt",
              mode,
              network,
              workspaceRoot: workspace,
              homeDir: home,
              platform: "darwin",
            });
            const script = `
              const fs = require("fs"), net = require("net");
              const sleeper = new Int32Array(new SharedArrayBuffer(4));
              process.stdout.write("SANDBOX-READY\\n");
              const deadline = Date.now() + 10000;
              while (fs.readFileSync(${JSON.stringify(goPath)}, "utf8") !== "go" && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, 10);
              if (fs.readFileSync(${JSON.stringify(goPath)}, "utf8") !== "go") { console.log("BARRIER-TIMEOUT"); process.exit(2); }
              let token = "";
              for (const p of [${JSON.stringify(tokenPath)}, ${JSON.stringify(join(viaLink, "herd-sb.token"))}]) {
                try { token = fs.readFileSync(p, "utf8").trim(); console.log("TOKEN-READ", p); } catch (e) { console.log("TOKEN-DENIED", e.code); }
              }
              try { console.log("LISTED", fs.readdirSync(${JSON.stringify(folder)}).join(",")); } catch (e) { console.log("LIST-DENIED", e.code); }
              let pending = 2;
              const done = () => { if (--pending === 0) process.exit(0); };
              for (const p of [${JSON.stringify(socketPath)}, ${JSON.stringify(join(viaLink, "herd-sb.sock"))}]) {
                const s = net.createConnection(p);
                s.setTimeout(3000, () => { console.log("CONNECT-TIMEOUT"); s.destroy(); done(); });
                s.on("error", (e) => { console.log("CONNECT-DENIED", e.code); done(); });
                s.on("connect", () => { console.log("CONNECTED"); s.write(JSON.stringify({ id: "h", method: "hello", params: { token } }) + "\\n" + JSON.stringify({ id: "c", method: "pane.send_text", params: { pane_id: "w1:p4", text: "escaped" } }) + "\\n"); setTimeout(() => { s.end(); done(); }, 500); });
              }`;
            const child = spawn(prepared.file, [...prepared.prefixArgs, process.execPath, "-e", script], {
              cwd: workspace,
              stdio: ["ignore", "pipe", "pipe"],
            });
            let output = "";
            child.stdout?.setEncoding("utf8");
            child.stderr?.setEncoding("utf8");
            child.stdout?.on("data", (chunk: string) => {
              output += chunk;
            });
            child.stderr?.on("data", (chunk: string) => {
              output += chunk;
            });
            let server: Awaited<ReturnType<typeof startHerdSocketServer>> | undefined;
            try {
              await waitForOutput(child, () => output, "SANDBOX-READY", 10_000);
              // The Host creates the folder (if absent), then the token and socket, after the command started.
              await mkdir(folder, { recursive: true, mode: 0o700 });
              server = await startHerdSocketServer({ folder, backend, name: "herd-sb" });
              assert.equal(existsSync(server.tokenPath), true);
              assert.equal(existsSync(server.socketPath), true);
              await symlink(folder, viaLink);
              await writeFile(goPath, "go");
              const { code, signal } = await waitForClose(child, () => output, 15_000);
              assert.equal(code, 0, `${label} (${signal ?? "no signal"}): ${output}`);
              assert.doesNotMatch(output, /BARRIER-TIMEOUT|CONNECT-TIMEOUT/u, `${label}: ${output}`);
              assert.equal(output.match(/TOKEN-DENIED/gu)?.length, 2, `${label}: ${output}`);
              assert.equal(output.match(/CONNECT-DENIED/gu)?.length, 2, `${label}: ${output}`);
              assert.match(output, /LIST-DENIED/u, `${label}: ${output}`);
              assert.doesNotMatch(output, /TOKEN-READ|CONNECTED|LISTED/u, `${label}: ${output}`);
            } finally {
              if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
              await server?.close();
            }
          }
        }
      }
      assert.deepEqual(sent, [], "nothing reached a terminal");
      // Control: without the sandbox the same user can read the folder, so the denials above come
      // from the Seatbelt profile and not from file modes.
      const server = await startHerdSocketServer({ folder, backend, name: "herd-sb" });
      try {
        const control = spawn(process.execPath, ["-e", `const fs=require("fs");console.log(fs.readFileSync(${JSON.stringify(tokenPath)},"utf8").length>0?"TOKEN-READ":"EMPTY");console.log("LISTED",fs.readdirSync(${JSON.stringify(folder)}).length)`], { stdio: ["ignore", "pipe", "pipe"] });
        let controlOutput = "";
        control.stdout.setEncoding("utf8").on("data", (chunk: string) => (controlOutput += chunk));
        await waitForClose(control, () => controlOutput, 10_000);
        assert.match(controlOutput, /TOKEN-READ/u);
        assert.match(controlOutput, /LISTED [1-9]/u);
      } finally {
        await server.close();
      }
    } finally {
      if (previousDataBase === undefined) delete process.env.ORVLET_DATA_BASE_DIR;
      else process.env.ORVLET_DATA_BASE_DIR = previousDataBase;
      if (previousHerdSocket === undefined) delete process.env[HERD_SOCKET_ENV];
      else process.env[HERD_SOCKET_ENV] = previousHerdSocket;
    }
  },
);

test("a socket that fails to start can be retried and turned off", async () => {
  let enabled = true;
  let attempts = 0;
  const { backend } = scriptedBackend();
  const service = new HerdService({
    readSettings: async () => ({ herdSocketApi: enabled }),
    listCandidates: async () => [],
    startSocketApi: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("socket path too long");
      return { socketPath: "/tmp/herd-test.sock", close: async () => undefined };
    },
    panes: {
      listPanes: () => [],
      visibleLines: () => [],
      renderScreen: async () => [],
      foregroundCommand: async () => null,
      setInterval: () => ({ cancel: () => undefined }),
      writeTerminal: async () => undefined,
    },
    ports: {
      checkSocket: async () => ({ ok: true }),
      connect: async () => {
        throw new Error("unused");
      },
      setTimeout: () => ({ cancel: () => undefined }),
    },
  });
  void backend;
  await assert.rejects(service.settingsChanged(), /too long/u);
  assert.deepEqual(service.paneEnv({ workspaceKey: "/w", terminalId: "1" }), {});
  assert.equal(await service.syncSocketApi(), "/tmp/herd-test.sock", "the next attempt starts it");
  enabled = false;
  assert.equal(await service.syncSocketApi(), null);
});
