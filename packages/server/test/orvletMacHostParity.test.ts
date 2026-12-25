import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { chmod, mkdir, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import test, { after } from "node:test";
import type { IServerChannel } from "@orvlet/rpc";
import { createTerminalService } from "@orvlet/services/node";
import type { ISettingService } from "@orvlet/services/setting/setting";
import { ServiceChannels, type AppSettings } from "@orvlet/shared";
import {
  ORVLET_MAC_NATIVE_HOST_ENV,
  ensurePrivateTerminalHostDirectory,
  isAuthenticatedNativeMacLoopbackHost,
  resolveNativeMacPersistentTerminalHostConfig,
  resolveNativeMacTerminalHostDir,
  takeNativeMacHostFlag,
} from "../src/entry-http.js";
import {
  APPROVED_NATIVE_MAC_REMOTE_CHANNELS,
  APPROVED_NATIVE_MAC_TERMINAL_CHANNELS,
  ORVLET_LITE_SESSION_COOKIE_NAME,
  PERSISTENT_TERMINAL_HOST_METHODS,
  resolveCanonicalWebRpcWorkspaceKey,
  verifyOrvletMacLoopbackSession,
  webRpcAdmission,
  type OrvletMacLoopbackSessionVerificationInput,
} from "../src/webRpcAdmission.js";

const SCRATCH_ROOT = (() => {
  // Keep paths short so `<storageRoot>/terminal-host/host.sock` stays under macOS's 103-byte limit.
  const dir = mkdtempSync(join("/private/tmp", "om16-"));
  return dir;
})();

after(() => {
  rmSync(SCRATCH_ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function createSettingStub(keepRunning: boolean): ISettingService {
  const settings: AppSettings = {
    terminalKeepRunningAfterQuit: keepRunning,
    terminalInheritSystemProfile: false,
    terminalShellIntegration: false,
  };
  return {
    get: async () => settings,
    update: async (patch) => Object.assign(settings, patch),
    reset: async () => settings,
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

const entryUrl = new URL("../src/entry-http.ts", import.meta.url).href;

function runEntryStartupProbe(options: {
  env?: Record<string, string | undefined>;
  stdinLine?: string;
}): {
  hasTerminalHost: boolean;
  terminalHostDir: string | null;
  terminalHostMode: number | null;
  nativeFlagStillInEnv: boolean;
  host: string;
  authRequired: boolean;
} {
  const fixture = `
    import { statSync } from "node:fs";
    import { registerHooks } from "node:module";
    let capturedServicesOptions = null;
    const replacements = new Map([
      ["@orvlet/services/node", \`
        export const getAppConfigDir = () => \${JSON.stringify(process.env.ORVLET_STORAGE_DIR ? process.env.ORVLET_STORAGE_DIR + "/v2" : "/fixture/v2")};
        export function createLocalServices(options) {
          globalThis.__capturedServicesOptions = options;
          globalThis.__nativeFlagStillInEnv = Object.hasOwn(process.env, ${JSON.stringify(ORVLET_MAC_NATIVE_HOST_ENV)});
          return {};
        }
      \`],
      ["./bundledOrvletBuiltinProviderConfig.js", "export const materializeBundledOrvletBuiltinProviderConfig = async () => undefined, readBundledOrvletBuiltinProviderConfig = () => undefined;"],
      ["@orvlet/shared/stdio-stream-guard", "export const guardProcessOutputStreams = () => {};"],
      ["./http.js", \`
        import { statSync } from "node:fs";
        export function createHttpServer(services, _port, options) {
          Promise.resolve(typeof services === "function" ? services() : services).then(() => {
            const th = globalThis.__capturedServicesOptions?.terminalHost;
            let mode = null;
            if (th?.dir) {
              try { mode = statSync(th.dir).mode & 0o777; } catch { mode = null; }
            }
            console.log(JSON.stringify({
              hasTerminalHost: Boolean(th),
              terminalHostDir: th?.dir ?? null,
              terminalHostMode: mode,
              nativeFlagStillInEnv: Boolean(globalThis.__nativeFlagStillInEnv),
              host: options?.host ?? "127.0.0.1",
              authRequired: Boolean(options?.authRequired),
            }));
          });
        }
      \`],
    ]);
    const entry = ${JSON.stringify(entryUrl)};
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL === entry && replacements.has(specifier)) {
          return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(replacements.get(specifier)) };
        }
        return nextResolve(specifier, context);
      },
    });
    await import(entry);
  `;

  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", fixture],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...options.env },
      input: options.stdinLine,
      timeout: 15_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, `entry-http probe failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return JSON.parse(result.stdout.trim());
}

test("entry-http enables persistent terminal host ONLY for authenticated native-Mac 127.0.0.1 loopback mode", async () => {
  const storageRoot = join(SCRATCH_ROOT, "cfg");
  await mkdir(storageRoot, { recursive: true, mode: 0o700 });

  // Ordinary non-native web server (even with authToken on 127.0.0.1) keeps persistent terminals off.
  assert.equal(
    isAuthenticatedNativeMacLoopbackHost({
      env: {},
      listenHost: "127.0.0.1",
      authToken: "secret-token",
    }),
    false,
  );
  assert.equal(
    resolveNativeMacPersistentTerminalHostConfig({
      env: {},
      listenHost: "127.0.0.1",
      authToken: "secret-token",
      storageRoot,
    }),
    undefined,
  );

  // Unauthenticated native-Mac flag MUST fail closed.
  for (const authToken of [undefined, "", "   "]) {
    assert.equal(
      resolveNativeMacPersistentTerminalHostConfig({
        nativeMacHost: true,
        listenHost: "127.0.0.1",
        authToken,
        storageRoot,
      }),
      undefined,
    );
  }

  // Non-exact-127.0.0.1 listeners MUST fail closed even with native flag and auth token.
  for (const listenHost of ["0.0.0.0", "::", "::1", "localhost", "192.168.1.50", "127.0.0.2"]) {
    assert.equal(
      resolveNativeMacPersistentTerminalHostConfig({
        nativeMacHost: true,
        listenHost,
        authToken: "secret-token",
        storageRoot,
      }),
      undefined,
    );
  }

  // Authenticated native-Mac loopback mode resolves private storage under the window's storage root.
  const config = resolveNativeMacPersistentTerminalHostConfig({
    env: { [ORVLET_MAC_NATIVE_HOST_ENV]: "1" },
    listenHost: "127.0.0.1",
    authToken: "secret-token",
    storageRoot,
  });
  assert.ok(config);
  assert.equal(config.dir, join(storageRoot, "terminal-host"));
  assert.ok(config.launcher.args.includes("--orvlet-terminal-host"));

  // Deep storage roots gracefully compact/fallback to stay within macOS's 103-byte Unix socket cap.
  const deepStorageRoot = join(SCRATCH_ROOT, "a".repeat(95));
  const compactDir = resolveNativeMacTerminalHostDir(deepStorageRoot);
  assert.ok(Buffer.byteLength(join(compactDir, "host.sock"), "utf8") <= 103);

  // takeNativeMacHostFlag reads once and removes the env var so children never inherit it.
  const envCopy: NodeJS.ProcessEnv = { [ORVLET_MAC_NATIVE_HOST_ENV]: "1" };
  assert.equal(takeNativeMacHostFlag(envCopy), true);
  assert.equal(Object.hasOwn(envCopy, ORVLET_MAC_NATIVE_HOST_ENV), false);
  assert.equal(takeNativeMacHostFlag(envCopy), false);
});

test("ensurePrivateTerminalHostDirectory enforces 0700 and refuses symlinks or non-private directories", async () => {
  const privateDir = join(SCRATCH_ROOT, "priv-ok");
  await ensurePrivateTerminalHostDirectory(privateDir);
  const info = await stat(privateDir);
  assert.equal(info.mode & 0o777, 0o700);

  const worldReadableDir = join(SCRATCH_ROOT, "priv-bad-mode");
  await mkdir(worldReadableDir, { mode: 0o755 });
  await chmod(worldReadableDir, 0o755);
  await assert.rejects(
    ensurePrivateTerminalHostDirectory(worldReadableDir),
    /not private/u,
  );

  const symlinkPath = join(SCRATCH_ROOT, "priv-symlink");
  await symlink(privateDir, symlinkPath);
  await assert.rejects(
    ensurePrivateTerminalHostDirectory(symlinkPath),
    /not private/u,
  );
});

test("entry-http startup probe wires persistent terminals only in authenticated native-Mac loopback mode", async () => {
  const storageRoot = join(SCRATCH_ROOT, "probe-store");
  await mkdir(storageRoot, { recursive: true, mode: 0o700 });

  // 1. Ordinary web server (authenticated on loopback, without ORVLET_MAC_NATIVE_HOST): no persistent host.
  const ordinary = runEntryStartupProbe({
    env: {
      PORT: "0",
      ORVLET_SERVER_HOST: "127.0.0.1",
      ORVLET_SERVER_AUTH_TOKEN_STDIN: "1",
      ORVLET_STORAGE_DIR: storageRoot,
    },
    stdinLine: "ordinary-token ordinary-login\n",
  });
  assert.equal(ordinary.hasTerminalHost, false);
  assert.equal(ordinary.terminalHostDir, null);
  assert.equal(ordinary.authRequired, true);

  // 2. Native flag set, but unauthenticated: fails closed.
  const unauthenticated = runEntryStartupProbe({
    env: {
      PORT: "0",
      ORVLET_SERVER_HOST: "127.0.0.1",
      [ORVLET_MAC_NATIVE_HOST_ENV]: "1",
      ORVLET_STORAGE_DIR: storageRoot,
    },
  });
  assert.equal(unauthenticated.hasTerminalHost, false);
  assert.equal(unauthenticated.nativeFlagStillInEnv, false);

  // 3. Native flag + auth, but exposed non-loopback host (0.0.0.0): fails closed.
  const nonLoopback = runEntryStartupProbe({
    env: {
      PORT: "0",
      ORVLET_SERVER_HOST: "0.0.0.0",
      ORVLET_SERVER_AUTH_TOKEN_STDIN: "1",
      [ORVLET_MAC_NATIVE_HOST_ENV]: "1",
      ORVLET_STORAGE_DIR: storageRoot,
    },
    stdinLine: "exposed-token exposed-login\n",
  });
  assert.equal(nonLoopback.hasTerminalHost, false);
  assert.equal(nonLoopback.host, "0.0.0.0");

  // 4. Authenticated native-Mac loopback Host: enables 0700 terminal host under storageRoot and strips env flag.
  const nativeMac = runEntryStartupProbe({
    env: {
      PORT: "0",
      ORVLET_SERVER_HOST: "127.0.0.1",
      ORVLET_SERVER_AUTH_TOKEN_STDIN: "1",
      [ORVLET_MAC_NATIVE_HOST_ENV]: "1",
      ORVLET_STORAGE_DIR: storageRoot,
    },
    stdinLine: "mac-token mac-login\n",
  });
  assert.equal(nativeMac.hasTerminalHost, true);
  assert.equal(nativeMac.terminalHostDir, join(storageRoot, "terminal-host"));
  assert.equal(nativeMac.terminalHostMode, 0o700);
  assert.equal(nativeMac.nativeFlagStillInEnv, false);
  assert.equal(nativeMac.authRequired, true);
});

test("OrvletMac persistent terminal host survives disconnect/reconnect and reattaches with scrollback, while ordinary mode reports unsupported", async (t) => {
  // Ordinary web mode (no persistentHost): reports unsupported.
  const ordinaryTerminalService = createTerminalService({
    settingService: createSettingStub(true),
  });
  t.after(async () => {
    await ordinaryTerminalService.disposeAll();
  });
  assert.deepEqual(await ordinaryTerminalService.getBackgroundTerminalStatus(), {
    supported: false,
    running: 0,
  });

  // Native-Mac authenticated loopback mode: persistent terminal survives host service reload and reattaches cleanly.
  const storageRoot = join(SCRATCH_ROOT, "pty");
  const workspaceA = join(SCRATCH_ROOT, "ws-a");
  const workspaceB = join(SCRATCH_ROOT, "ws-b");
  const hostTmpDir = join(SCRATCH_ROOT, "htmp");
  await Promise.all([
    mkdir(storageRoot, { recursive: true, mode: 0o700 }),
    mkdir(workspaceA, { recursive: true }),
    mkdir(workspaceB, { recursive: true }),
    mkdir(hostTmpDir, { recursive: true }),
  ]);

  const persistentHost = resolveNativeMacPersistentTerminalHostConfig({
    nativeMacHost: true,
    listenHost: "127.0.0.1",
    authToken: "mac-session-secret",
    storageRoot,
    launcherEnv: { TMPDIR: hostTmpDir },
    limits: { idleMs: 60_000, emptyExitMs: 5_000 },
  });
  assert.ok(persistentHost);
  await ensurePrivateTerminalHostDirectory(persistentHost.dir);
  assert.equal((await stat(persistentHost.dir)).mode & 0o777, 0o700);

  const settingService = createSettingStub(true);
  const firstService = createTerminalService({
    settingService,
    persistentHost,
  });
  let secondService: ReturnType<typeof createTerminalService> | null = null;

  t.after(async () => {
    await (secondService ?? firstService).endBackgroundTerminals().catch(() => undefined);
    await firstService.disposeAll().catch(() => undefined);
    if (secondService) await secondService.disposeAll().catch(() => undefined);
  });

  assert.deepEqual(await firstService.getBackgroundTerminalStatus(), {
    supported: true,
    running: 0,
  });

  const created = await firstService.create({
    cols: 80,
    rows: 24,
    cwd: workspaceA,
    workspaceKey: workspaceA,
  });
  let firstOutput = "";
  const sub1 = firstService.onDynamicData(created.id)((chunk) => {
    firstOutput += chunk;
  });
  await firstService.write({ id: created.id, data: "echo ORVLET_MAC_SURVIVED_RELOAD_99\n" });
  await waitFor(
    () => firstOutput.includes("ORVLET_MAC_SURVIVED_RELOAD_99"),
    "initial terminal output before detach",
  );
  sub1.dispose();

  // Detach the first Local Host service (simulating reload/restart while the detached terminal host stays alive).
  await firstService.disposeAll();

  // Reconnect with a fresh Local Host terminal service pointing at the same private storage root.
  secondService = createTerminalService({
    settingService,
    persistentHost,
  });
  const statusAfterReload = await secondService.getBackgroundTerminalStatus();
  assert.equal(statusAfterReload.supported, true);
  assert.equal(statusAfterReload.running, 1);

  assert.deepEqual(await secondService.listBackgroundTerminals({ workspaceKey: workspaceA }), {
    unattached: 1,
  });
  assert.deepEqual(await secondService.listBackgroundTerminals({ workspaceKey: workspaceB }), {
    unattached: 0,
  });

  const reattached = await secondService.create({
    cols: 80,
    rows: 24,
    cwd: workspaceA,
    workspaceKey: workspaceA,
    reattach: true,
  });
  assert.ok(reattached.restored, "expected reattached session with restored scrollback");
  assert.equal(reattached.restored.exited, null);
  assert.ok(reattached.restored.scrollback.includes("ORVLET_MAC_SURVIVED_RELOAD_99"));

  let liveAfterReattach = "";
  const sub2 = secondService.onDynamicData(reattached.id)((chunk) => {
    liveAfterReattach += chunk;
  });
  await secondService.write({ id: reattached.id, data: "echo LIVE_AFTER_REATTACH_77\n" });
  await waitFor(
    () => liveAfterReattach.includes("LIVE_AFTER_REATTACH_77"),
    "live output after reattach",
  );
  sub2.dispose();

  const ended = await secondService.endBackgroundTerminals();
  assert.equal(ended.ended, 1);
  await waitFor(async () => {
    try {
      const status = await secondService!.getBackgroundTerminalStatus();
      return status.supported === true && status.running === 0;
    } catch {
      return false;
    }
  }, "terminal host to exit cleanly after endBackgroundTerminals");
});

function createValidMacLoopbackSession(
  overrides: Partial<OrvletMacLoopbackSessionVerificationInput> = {},
): OrvletMacLoopbackSessionVerificationInput {
  return {
    nativeMacHostEnabled: true,
    listenHost: "127.0.0.1",
    listenPort: 45123,
    origin: "http://127.0.0.1:45123",
    host: "127.0.0.1:45123",
    hasVerifiedHttpOnlySessionCookie: true,
    cookieHeader: `${ORVLET_LITE_SESSION_COOKIE_NAME}=verified-session-cookie-hmac`,
    expectedSessionCookieValue: "verified-session-cookie-hmac",
    ...overrides,
  };
}

function registerMockChannels(
  admission: ReturnType<typeof webRpcAdmission>,
  names: readonly string[],
) {
  const registered = new Map<string, IServerChannel>();
  const calls: Array<{ channel: string; method: string; args: unknown }> = [];
  for (const name of names) {
    admission.registerChannel(name, {
      listen: () => ({ dispose: () => {} }) as never,
      call: async <T>(_ctx: string, method: string, args?: unknown) => {
        calls.push({ channel: name, method, args });
        return { ok: true, channel: name, method } as T;
      },
    });
  }
  return { registered, calls };
}

test("verifyOrvletMacLoopbackSession requires exact 127.0.0.1 origin, HttpOnly cookie, and explicit native flag", () => {
  const valid = verifyOrvletMacLoopbackSession(createValidMacLoopbackSession());
  assert.deepEqual(valid, {
    admitted: true,
    profile: "orvlet-mac-loopback",
    origin: "http://127.0.0.1:45123",
  });

  const invalidCases: Array<[string, Partial<OrvletMacLoopbackSessionVerificationInput>]> = [
    ["native flag off", { nativeMacHostEnabled: false }],
    ["0.0.0.0 listener", { listenHost: "0.0.0.0" }],
    ["IPv6 ::1 listener", { listenHost: "::1" }],
    ["localhost listener", { listenHost: "localhost" }],
    ["missing origin", { origin: undefined }],
    ["external origin", { origin: "https://evil.example", host: "evil.example" }],
    ["localhost origin", { origin: "http://localhost:45123", host: "localhost:45123" }],
    ["https loopback origin", { origin: "https://127.0.0.1:45123" }],
    ["embedded credentials in origin", { origin: "http://user:pass@127.0.0.1:45123" }],
    ["origin missing explicit port", { origin: "http://127.0.0.1", host: "127.0.0.1" }],
    ["origin port mismatch against listenPort", { listenPort: 50000 }],
    ["Host header mismatch", { host: "127.0.0.1:9999" }],
    ["HttpOnly cookie not verified", { hasVerifiedHttpOnlySessionCookie: false }],
    ["cookie value mismatch", { cookieHeader: `${ORVLET_LITE_SESSION_COOKIE_NAME}=wrong` }],
    ["cookie header missing", { cookieHeader: undefined }],
  ];

  for (const [label, overrides] of invalidCases) {
    const result = verifyOrvletMacLoopbackSession(createValidMacLoopbackSession(overrides));
    assert.equal(result.admitted, false, `Expected failure for case: ${label}`);
    assert.equal(result.profile, "public-web", `Expected fail-closed public-web for case: ${label}`);
  }
});

test("webRpcAdmission blocks privileged, remote-workspace, and persistent-terminal channels on public web", async () => {
  const channels = new Map<string, IServerChannel>();
  const admission = webRpcAdmission({
    registerChannel: (name, channel) => channels.set(name, channel),
  });
  const allChannels = [
    ServiceChannels.Credential,
    ServiceChannels.SecretRequests,
    ServiceChannels.ProviderProvisioningTarget,
    ServiceChannels.OrvletAgent,
    ServiceChannels.Environments,
    ServiceChannels.WorkspaceTasks,
    ServiceChannels.Terminal,
    ServiceChannels.File,
    ...APPROVED_NATIVE_MAC_REMOTE_CHANNELS,
    ...APPROVED_NATIVE_MAC_TERMINAL_CHANNELS,
  ];
  const { calls } = registerMockChannels(admission, allChannels);

  // Denied channels are never registered on public web.
  for (const denied of [
    ServiceChannels.Credential,
    ServiceChannels.SecretRequests,
    ServiceChannels.ProviderProvisioningTarget,
    ...APPROVED_NATIVE_MAC_REMOTE_CHANNELS,
    ...APPROVED_NATIVE_MAC_TERMINAL_CHANNELS,
  ]) {
    assert.equal(channels.has(denied), false, `Expected public web to exclude channel ${denied}`);
  }

  // Persistent-terminal host methods are rejected on public web.
  const terminal = channels.get(ServiceChannels.Terminal)!;
  for (const method of PERSISTENT_TERMINAL_HOST_METHODS) {
    await assert.rejects(
      terminal.call("", method, [{ workspaceKey: "/tmp/local" }]),
      /native Mac Local Host access/u,
    );
  }
  await assert.rejects(
    terminal.call("", "create", [{ cols: 80, rows: 24, handoffId: "handoff-1" }]),
    /native Mac Local Host access/u,
  );

  // Remote workspace identity / remoteSessionId on generic channels is rejected on public web.
  await assert.rejects(
    channels.get(ServiceChannels.File)!.call("", "readFile", [
      {
        workspacePath: "/workspace/app",
        workspaceIdentity: "remote:ssh:alpha.example:22:dev:/workspace/app",
        remoteSessionId: "sess-a",
      },
    ]),
    /Remote workspace routing requires native Mac Local Host access/u,
  );
  await assert.rejects(
    terminal.call("", "create", [
      { cols: 80, rows: 24, workspaceKey: "remote:ssh:alpha.example:22:dev:/workspace/app" },
    ]),
    /Remote workspace routing requires native Mac Local Host access/u,
  );

  // Ordinary local web terminal creation still works cleanly.
  await terminal.call("", "create", [{ cols: 80, rows: 24, cwd: "/tmp/local", workspaceKey: "/tmp/local" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "create");
});

test("webRpcAdmission admits approved channels for verified OrvletMac loopback sessions while preserving equal-path remote workspace isolation", async () => {
  const channels = new Map<string, IServerChannel>();
  const admission = webRpcAdmission(
    { registerChannel: (name, channel) => channels.set(name, channel) },
    { session: createValidMacLoopbackSession() },
  );
  const allChannels = [
    ServiceChannels.Credential,
    ServiceChannels.SecretRequests,
    ServiceChannels.ProviderProvisioningTarget,
    ServiceChannels.OrvletAgent,
    ServiceChannels.Environments,
    ServiceChannels.WorkspaceTasks,
    ServiceChannels.Terminal,
    ServiceChannels.File,
    ...APPROVED_NATIVE_MAC_REMOTE_CHANNELS,
    ...APPROVED_NATIVE_MAC_TERMINAL_CHANNELS,
  ];
  const { calls } = registerMockChannels(admission, allChannels);

  // Credential/secret/provisioning channels remain strictly denied even on OrvletMac loopback.
  assert.equal(channels.has(ServiceChannels.Credential), false);
  assert.equal(channels.has(ServiceChannels.SecretRequests), false);
  assert.equal(channels.has(ServiceChannels.ProviderProvisioningTarget), false);
  await assert.rejects(
    channels.get(ServiceChannels.Environments)!.call("", "setSecret", []),
    /provider-management/u,
  );
  await assert.rejects(
    channels.get(ServiceChannels.WorkspaceTasks)!.call("", "savePipeline", []),
    /task-operation/u,
  );

  // Approved remote-workspace and persistent-terminal channels ARE admitted.
  for (const approved of [
    ...APPROVED_NATIVE_MAC_REMOTE_CHANNELS,
    ...APPROVED_NATIVE_MAC_TERMINAL_CHANNELS,
  ]) {
    assert.equal(channels.has(approved), true, `Expected OrvletMac loopback to admit channel ${approved}`);
  }

  // Persistent-terminal host operations work on OrvletMac loopback.
  const terminal = channels.get(ServiceChannels.Terminal)!;
  await terminal.call("", "getBackgroundTerminalStatus", []);
  await terminal.call("", "listBackgroundTerminals", [{ workspaceKey: "/Users/dev/project" }]);

  // Equal-path remote workspaces on two distinct SSH hosts keep strictly separate canonical keys.
  const hostA = {
    workspacePath: "/workspace/app",
    workspaceIdentity: "remote:ssh:alpha.internal:22:dev:/workspace/app",
    remoteSessionId: "remote-session-alpha",
  };
  const hostB = {
    workspacePath: "/workspace/app",
    workspaceIdentity: "remote:ssh:beta.internal:22:dev:/workspace/app",
    remoteSessionId: "remote-session-beta",
  };
  const localSamePath = { workspacePath: "/workspace/app" };

  const keyA = resolveCanonicalWebRpcWorkspaceKey(hostA);
  const keyB = resolveCanonicalWebRpcWorkspaceKey(hostB);
  const keyLocal = resolveCanonicalWebRpcWorkspaceKey(localSamePath);
  assert.equal(keyA, hostA.workspaceIdentity);
  assert.equal(keyB, hostB.workspaceIdentity);
  assert.equal(keyLocal, "/workspace/app");
  assert.notEqual(keyA, keyB);
  assert.notEqual(keyA, keyLocal);
  assert.notEqual(keyB, keyLocal);

  const remoteFiles = channels.get(ServiceChannels.RemoteFiles)!;
  await remoteFiles.call("", "listDirectory", [hostA]);
  await remoteFiles.call("", "listDirectory", [hostB]);
  await terminal.call("", "listBackgroundTerminals", [{ workspaceKey: hostA.workspaceIdentity }]);
  await terminal.call("", "listBackgroundTerminals", [{ workspaceKey: hostB.workspaceIdentity }]);

  // Verify identities and remoteSessionIds were preserved verbatim without merging.
  const remoteListCalls = calls.filter((entry) => entry.channel === ServiceChannels.RemoteFiles);
  assert.equal(remoteListCalls.length, 2);
  assert.deepEqual(remoteListCalls[0]?.args, [hostA]);
  assert.deepEqual(remoteListCalls[1]?.args, [hostB]);

  // A remote session carrying ONLY a bare filesystem path (missing canonical remote workspaceIdentity) is rejected!
  await assert.rejects(
    remoteFiles.call("", "listDirectory", [
      { workspacePath: "/workspace/app", remoteSessionId: "remote-session-alpha" },
    ]),
    /canonical remote workspaceIdentity/u,
  );

  // Downgrading a remote workspaceIdentity via a colliding bare-path workspaceKey is rejected!
  await assert.rejects(
    channels.get(ServiceChannels.SkillSync)!.call("", "syncWorkspace", [
      { ...hostA, workspaceKey: "/workspace/app" },
    ]),
    /Workspace key mismatch/u,
  );

  // Malformed remote identity strings are rejected before invoking any service.
  await assert.rejects(
    remoteFiles.call("", "listDirectory", [
      { workspacePath: "/workspace/app", workspaceIdentity: "remote:ssh:incomplete", remoteSessionId: "sess-x" },
    ]),
    /Invalid remote workspace identity/u,
  );
});
