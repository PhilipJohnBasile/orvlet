// Run with: pnpm exec tsx --test tests/private-state-guard-seal.test.ts
// Regression suite for sealing Seatbelt private-state guard escapes & token leaks
// (specs/command-sandbox.md, specs/mcp-sandbox.md, specs/shell-environment-policy.md):
// 1. buildPrivateStateSeatbeltProfile enforces PROVIDER_HOST_DENY_RULES & TERMINAL_HOST_DENY_RULES.
// 2. Private-state rules read-deny foundation-models-bridge-*.json, v2/run/plugin-routes,
//    v2/run/provider-hosts, v2/run/agent-keepers, and sensitive userData/sessionData cookies/storage.
// 3. ORVLET_FOUNDATION_MODELS_STATE_FILE (and matching internal bridge/state env vars) are scrubbed
//    from untrusted child spawns (Bash, MCP, LSP, workflows, verify, Git) while preserved by
//    sanitizeOrvletRuntimeEnv for Local Host and agent bootstrap.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { McpServerConfig } from "@orvlet/contracts";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "../packages/shared/src/managed-requirements.ts";
import {
  buildPrivateStateSeatbeltProfile,
  orvletPrivateStateLocations,
  privateStateSeatbeltRules,
  PROVIDER_HOST_DENY_RULES,
  seatbeltCommandPrefix,
  TERMINAL_HOST_DENY_RULES,
} from "../packages/shared/src/command-sandbox-spawn/index.ts";
import { planBubblewrapPrivateStateMounts } from "../packages/shared/src/command-sandbox-spawn/bubblewrap-private-state.ts";
import {
  FOUNDATION_MODELS_BASE_URL_ENV,
  FOUNDATION_MODELS_STATE_FILE_ENV,
  resolveFoundationModelsAuthHeaders,
  resolveFoundationModelsBaseUrl,
} from "../packages/shared/src/foundation-models-endpoint.ts";
import {
  buildOrvletToolEnvPassthroughEnv,
  sanitizeOrvletRuntimeEnv,
} from "../packages/shared/src/runtimeEnv.ts";
import { isOrvletPrivateStatePath } from "../packages/shared/src/secret-file-paths.ts";
import {
  filterInheritedEnvironment,
  isOrvletOwnedSecretVariable,
  isRestoredEnvironmentVariableAllowed,
} from "../packages/shared/src/shell-environment.ts";
import { getGitCommandEnv } from "../packages/services/src/git/config.ts";
import { checkEnvironment } from "../packages/services/src/git/verifyCommand.ts";
import { buildEditorServerEnv } from "../packages/services/src/language-servers/editorServerConnection.ts";
import { buildExecutionEnv } from "../apps/orvlet-cli/packages/adapters/src/exec/execution-command.ts";
import { NodeExecutionAdapter } from "../apps/orvlet-cli/packages/adapters/src/exec/node-execution-adapter.ts";
import { buildLspProcessEnv } from "../apps/orvlet-cli/packages/adapters/src/lsp/launch.ts";
import { createMcpAdapter } from "../apps/orvlet-cli/packages/adapters/src/mcp/index.ts";
import { buildMcpStdioEnv } from "../apps/orvlet-cli/packages/adapters/src/mcp/network.ts";
import {
  buildWorkflowChildEnv,
  runScriptWorkflowChild,
} from "../apps/orvlet-cli/packages/bootstrap/src/app/script-workflow-process.ts";

const exec = promisify(execFile);
const darwin = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const MCP_WRITE_FIXTURE = resolve(
  import.meta.dirname,
  "../apps/orvlet-cli/packages/adapters/test/fixtures/mcp-write-fixture-server.mjs",
);

async function listenUnixSocket(socketPath: string): Promise<Server> {
  const server = createServer((socket) => {
    socket.end("SOCKET-ESCAPED\n");
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(socketPath, () => resolveListen());
  });
  return server;
}

function runGuardedBash(
  prefix: readonly string[],
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveRun) => {
    const child = spawn("/usr/bin/sandbox-exec", [...prefix, "/bin/bash", "-c", command], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.once("exit", (code) => resolveRun({ code, output }));
  });
}

test("buildPrivateStateSeatbeltProfile always includes provider-host and terminal-host deny rules", () => {
  for (const offline of [false, true]) {
    const emptyRules = buildPrivateStateSeatbeltProfile([], { offline });
    for (const rule of [...PROVIDER_HOST_DENY_RULES, ...TERMINAL_HOST_DENY_RULES]) {
      assert.ok(emptyRules.profile.includes(rule), `offline=${offline} missing ${rule}`);
    }
    const lines = emptyRules.profile.split("\n");
    assert.deepEqual(
      lines.slice(-TERMINAL_HOST_DENY_RULES.length),
      [...TERMINAL_HOST_DENY_RULES],
      "terminal-host deny rules come last",
    );
  }
});

test("isOrvletPrivateStatePath and bubblewrap plan cover plugin-routes, FM bridge state, host folders, and userData cookies", async (t) => {
  for (const privatePath of [
    "/Users/me/.orvlet/v2/run/plugin-routes/abcdef/123456.json",
    "/Users/me/.orvlet/v2/run/provider-hosts/engine.json",
    "/Users/me/.orvlet/v2/run/agent-keepers/0123456789abcdef0123456789abcdef/keeper.json",
    "/Users/me/Library/Application Support/Orvlet/foundation-models-bridge-12345.json",
    "/tmp/foundation-models-bridge-999.json.tmp.999.abcd",
    "/var/folders/x/T/orvlet-th-501-0123456789ab/token",
    "/var/folders/x/T/orvlet-provider-0123456789abcdef/engine.sock",
    "/var/folders/x/T/orvlet-mcp-0123456789abcdef/bridge.sock",
    "/var/folders/x/T/orvlet-agent-0123456789abcdef/keeper.sock",
  ]) {
    assert.equal(isOrvletPrivateStatePath(privatePath), true, privatePath);
  }
  // SSH agent socket and ordinary settings stay reachable.
  assert.equal(isOrvletPrivateStatePath("/Users/me/.orvlet/v2/run/ssh-agent/agent.sock"), false);
  assert.equal(isOrvletPrivateStatePath("/Users/me/Library/Application Support/Orvlet/settings.json"), false);

  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-bwrap-seal-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const userData = join(home, "custom-userdata");
  const pluginRoutes = join(home, ".orvlet", "v2", "run", "plugin-routes");
  const networkDir = join(userData, "session", "Network");
  const partitionsDir = join(userData, "session", "Partitions");
  const fmFile = join(userData, "foundation-models-bridge-42.json");
  const cookiesFile = join(userData, "Cookies");
  const settingsFile = join(userData, "settings.json");
  await mkdir(pluginRoutes, { recursive: true });
  await mkdir(join(home, ".orvlet", "herd"), { recursive: true });
  await mkdir(networkDir, { recursive: true });
  await mkdir(partitionsDir, { recursive: true });
  await writeFile(fmFile, '{"status":"ready","authToken":"FM-SECRET"}\n');
  await writeFile(cookiesFile, "COOKIE-SECRET\n");
  await writeFile(settingsFile, '{"ok":true}\n');

  const locations = orvletPrivateStateLocations(
    {
      HOME: home,
      ORVLET_DESKTOP_USER_DATA_DIR: userData,
      [FOUNDATION_MODELS_STATE_FILE_ENV]: fmFile,
    },
    home,
  );
  const plan = planBubblewrapPrivateStateMounts({
    locations,
    writableRoots: [home],
  });
  assert.ok(plan.hiddenFolders.includes(pluginRoutes));
  assert.ok(plan.hiddenFolders.includes(networkDir));
  assert.ok(plan.hiddenFolders.includes(partitionsDir));
  assert.ok(plan.hiddenFiles.includes(fmFile));
  assert.ok(plan.hiddenFiles.includes(cookiesFile));
  assert.equal(plan.hiddenFiles.includes(settingsFile), false, "ordinary settings.json is not hidden");
});

test("ORVLET_FOUNDATION_MODELS_STATE_FILE and internal bridge env vars are scrubbed from untrusted children while preserved for Host/agent bootstrap", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-fm-env-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "foundation-models-bridge-100.json");
  await writeFile(
    statePath,
    JSON.stringify({
      status: "ready",
      baseUrl: "http://127.0.0.1:18199/v1",
      authToken: "a".repeat(64),
    }),
  );

  const hostAndAgentEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/example",
    LANG: "en_US.UTF-8",
    [FOUNDATION_MODELS_STATE_FILE_ENV]: statePath,
    [FOUNDATION_MODELS_BASE_URL_ENV]: "http://127.0.0.1:18199/v1",
    ORVLET_CREDENTIAL_PASSPHRASE_FILE: "/Users/example/.pass",
    ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET: "/tmp/broker.sock",
    ORVLET_TERMINAL_HOST_DIR: "/tmp/orvlet-th-501-0123456789ab",
    ORVLET_COMMAND_SANDBOX: "full-access",
  };

  // 1. Local Host and Orvlet agent bootstrap (sanitizeOrvletRuntimeEnv) MUST preserve Apple FM env vars.
  const runtimeSanitized = sanitizeOrvletRuntimeEnv(hostAndAgentEnv);
  assert.equal(runtimeSanitized[FOUNDATION_MODELS_STATE_FILE_ENV], statePath);
  assert.equal(runtimeSanitized[FOUNDATION_MODELS_BASE_URL_ENV], "http://127.0.0.1:18199/v1");
  assert.equal(
    resolveFoundationModelsBaseUrl("http://127.0.0.1:18090/v1", runtimeSanitized),
    "http://127.0.0.1:18199/v1",
  );
  assert.deepEqual(
    resolveFoundationModelsAuthHeaders("http://127.0.0.1:18090/v1", runtimeSanitized),
    { authorization: `Bearer ${"a".repeat(64)}` },
  );
  // Never captured in tool-env-passthrough.
  assert.deepEqual(buildOrvletToolEnvPassthroughEnv(hostAndAgentEnv), {});

  // 2. Untrusted child env filtering strips them unconditionally, even when allowlisted or included.
  const permissivePolicy = {
    inherit: "all" as const,
    include: ["ORVLET_*"],
    secretAllowlist: ["ORVLET_*"],
  };
  for (const name of [
    FOUNDATION_MODELS_STATE_FILE_ENV,
    FOUNDATION_MODELS_BASE_URL_ENV,
    "ORVLET_CREDENTIAL_PASSPHRASE_FILE",
    "ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET",
    "ORVLET_TERMINAL_HOST_DIR",
  ]) {
    assert.equal(isOrvletOwnedSecretVariable(name, hostAndAgentEnv[name]!), true, name);
    assert.equal(isRestoredEnvironmentVariableAllowed(name, permissivePolicy, hostAndAgentEnv[name]), false, name);
  }
  const filtered = filterInheritedEnvironment(hostAndAgentEnv, permissivePolicy);
  assert.equal(filtered.env[FOUNDATION_MODELS_STATE_FILE_ENV], undefined);
  assert.equal(filtered.env[FOUNDATION_MODELS_BASE_URL_ENV], undefined);
  assert.equal(filtered.env.ORVLET_CREDENTIAL_PASSPHRASE_FILE, undefined);
  assert.equal(filtered.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET, undefined);
  assert.equal(filtered.env.ORVLET_TERMINAL_HOST_DIR, undefined);
  assert.equal(filtered.env.ORVLET_COMMAND_SANDBOX, "full-access");
  assert.ok(filtered.removedSecretNames.includes(FOUNDATION_MODELS_STATE_FILE_ENV));

  // 3. Every untrusted child env builder strips ORVLET_FOUNDATION_MODELS_STATE_FILE.
  const execEnv = buildExecutionEnv(undefined, { processEnv: hostAndAgentEnv, platform: "darwin", environmentPolicy: permissivePolicy });
  const mcpEnv = buildMcpStdioEnv({ env: hostAndAgentEnv, environmentPolicy: permissivePolicy });
  const agentLspEnv = buildLspProcessEnv(hostAndAgentEnv, undefined, permissivePolicy);
  const editorLspEnv = buildEditorServerEnv(hostAndAgentEnv, "/usr/bin/node", undefined, permissivePolicy);
  const verifyEnv = checkEnvironment(hostAndAgentEnv, permissivePolicy);
  const workflowEnv = buildWorkflowChildEnv(hostAndAgentEnv);
  for (const [label, built] of [
    ["buildExecutionEnv", execEnv],
    ["buildMcpStdioEnv", mcpEnv],
    ["buildLspProcessEnv", agentLspEnv],
    ["buildEditorServerEnv", editorLspEnv],
    ["checkEnvironment", verifyEnv],
    ["buildWorkflowChildEnv", workflowEnv],
  ] as const) {
    assert.equal(built[FOUNDATION_MODELS_STATE_FILE_ENV], undefined, `${label} stripped state file`);
    assert.equal(built[FOUNDATION_MODELS_BASE_URL_ENV], undefined, `${label} stripped base URL`);
    assert.equal(built.ORVLET_TERMINAL_HOST_DIR, undefined, `${label} stripped terminal host dir`);
    assert.equal(built.ORVLET_CREDENTIAL_PASSPHRASE_FILE, undefined, `${label} stripped passphrase file`);
    assert.equal(built.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET, undefined, `${label} stripped broker socket`);
  }

  // 4. Desktop Git command env also strips ORVLET_FOUNDATION_MODELS_STATE_FILE.
  const prevFmState = process.env[FOUNDATION_MODELS_STATE_FILE_ENV];
  process.env[FOUNDATION_MODELS_STATE_FILE_ENV] = statePath;
  try {
    const gitEnv = getGitCommandEnv();
    assert.equal(gitEnv[FOUNDATION_MODELS_STATE_FILE_ENV], undefined);
  } finally {
    if (prevFmState === undefined) delete process.env[FOUNDATION_MODELS_STATE_FILE_ENV];
    else process.env[FOUNDATION_MODELS_STATE_FILE_ENV] = prevFmState;
  }
});

test(
  "live Seatbelt private-state guard blocks terminal-host token/socket, provider-host, plugin-routes, FM bridge state, and userData cookies",
  { skip: !darwin, timeout: 120_000 },
  async (t) => {
    // Keep socket paths short (<104 bytes on macOS sockaddr_un) by using /tmp.
    const shortBase = await realpath(await mkdtemp(join("/tmp", "ov-s-")));
    t.after(() => rm(shortBase, { recursive: true, force: true }));

    const home = join(shortBase, "h");
    const project = join(home, "p");
    const thDir = join(shortBase, "orvlet-th-501-0123456789ab");
    const phTmpDir = join(shortBase, "orvlet-provider-0123456789abcdef");
    const phRunDir = join(home, ".orvlet", "v2", "run", "provider-hosts");
    const pluginRoutesDir = join(home, ".orvlet", "v2", "run", "plugin-routes", "plug1");
    const agentKeepersDir = join(home, ".orvlet", "v2", "run", "agent-keepers", "0123456789abcdef0123456789abcdef");
    const sshAgentDir = join(home, ".orvlet", "v2", "run", "ssh-agent");
    const userDataDefault = join(home, "Library", "Application Support", "Orvlet");
    const userDataDev = join(home, "Library", "Application Support", "Orvlet Dev");
    const userDataCustom = join(shortBase, "ud");
    const sessionDataCustom = join(shortBase, "sd");

    for (const dir of [
      project,
      thDir,
      phTmpDir,
      phRunDir,
      pluginRoutesDir,
      agentKeepersDir,
      sshAgentDir,
      join(userDataDefault, "session", "Network"),
      join(userDataDefault, "session", "Partitions", "persist:orvlet-embedded-browser"),
      join(userDataDefault, "Local Storage", "leveldb"),
      join(userDataDefault, "chrome-for-orvlet", "Default"),
      userDataDev,
      join(userDataCustom, "Network"),
      join(sessionDataCustom, "Partitions", "p1"),
    ]) {
      await mkdir(dir, { recursive: true });
    }

    const thToken = join(thDir, "token");
    const thSock = join(thDir, "host.sock");
    const phRunRecord = join(phRunDir, "engine.json");
    const phTmpSock = join(phTmpDir, "engine.sock");
    const pluginRouteFile = join(pluginRoutesDir, "sess1.json");
    const agentKeeperFile = join(agentKeepersDir, "keeper.json");
    const sshAgentMarker = join(sshAgentDir, "agent.marker");
    const fmDefault = join(userDataDefault, "foundation-models-bridge-1234.json");
    const fmDev = join(userDataDev, "foundation-models-bridge-5678.json.tmp.5678.abcd");
    const fmTemp = join(shortBase, "foundation-models-bridge-9999.json");
    const fmCustomPath = join(shortBase, "custom-fm-state.json");
    const cookieDefault = join(userDataDefault, "Cookies");
    const cookieSessionNet = join(userDataDefault, "session", "Network", "Cookies");
    const cookiePartition = join(userDataDefault, "session", "Partitions", "persist:orvlet-embedded-browser", "Cookies");
    const localStorageFile = join(userDataDefault, "Local Storage", "leveldb", "000001.log");
    const chromeCookie = join(userDataDefault, "chrome-for-orvlet", "Default", "Cookies");
    const pwGrants = join(userDataDefault, "browser-password-grants.json");
    const customNetCookie = join(userDataCustom, "Network", "Cookies");
    const customSessionPartition = join(sessionDataCustom, "Partitions", "p1", "Cookies");
    const ordinarySettings = join(userDataDefault, "settings.json");

    await writeFile(thToken, "SECRET-TH-TOKEN\n");
    await writeFile(phRunRecord, "SECRET-ENGINE-ATTACH\n");
    await writeFile(pluginRouteFile, '{"token":"SECRET-PLUGIN-ROUTE"}\n');
    await writeFile(agentKeeperFile, '{"token":"SECRET-AGENT-KEEPER"}\n');
    await writeFile(sshAgentMarker, "SSH-AGENT-OK\n");
    await writeFile(fmDefault, '{"authToken":"SECRET-FM-DEFAULT"}\n');
    await writeFile(fmDev, '{"authToken":"SECRET-FM-DEV"}\n');
    await writeFile(fmTemp, '{"authToken":"SECRET-FM-TEMP"}\n');
    await writeFile(fmCustomPath, '{"authToken":"SECRET-FM-CUSTOM"}\n');
    await writeFile(cookieDefault, "SECRET-COOKIE-DEFAULT\n");
    await writeFile(cookieSessionNet, "SECRET-COOKIE-SESSION-NET\n");
    await writeFile(cookiePartition, "SECRET-COOKIE-PARTITION\n");
    await writeFile(localStorageFile, "SECRET-LOCAL-STORAGE\n");
    await writeFile(chromeCookie, "SECRET-CHROME-COOKIE\n");
    await writeFile(pwGrants, "SECRET-PW-GRANTS\n");
    await writeFile(customNetCookie, "SECRET-CUSTOM-NET-COOKIE\n");
    await writeFile(customSessionPartition, "SECRET-CUSTOM-SESSION-PARTITION\n");
    await writeFile(ordinarySettings, "ORDINARY-SETTINGS-OK\n");

    const thServer = await listenUnixSocket(thSock);
    const phServer = await listenUnixSocket(phTmpSock);
    t.after(async () => {
      await new Promise<void>((done) => thServer.close(() => done()));
      await new Promise<void>((done) => phServer.close(() => done()));
    });

    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: home,
      TMPDIR: shortBase,
      ORVLET_DESKTOP_USER_DATA_DIR: userDataCustom,
      ORVLET_DESKTOP_SESSION_DATA_DIR: sessionDataCustom,
      [FOUNDATION_MODELS_STATE_FILE_ENV]: fmCustomPath,
    };

    const socketConnectScript = (socketPath: string) =>
      `${JSON.stringify(process.execPath)} -e 'const net=require("node:net");const s=net.createConnection(${JSON.stringify(socketPath)});s.on("data",d=>process.stdout.write(d));s.on("error",e=>{process.stderr.write(e.code+"\\n");process.exit(1);});'`;

    // Control without Seatbelt: proves the files and sockets are genuinely readable/connectable.
    const controlRead = await exec("/bin/cat", [thToken, fmDefault, pluginRouteFile], { env });
    assert.match(controlRead.stdout, /SECRET-TH-TOKEN/u);
    assert.match(controlRead.stdout, /SECRET-FM-DEFAULT/u);
    assert.match(controlRead.stdout, /SECRET-PLUGIN-ROUTE/u);
    const controlSocket = await exec("/bin/bash", ["-c", socketConnectScript(thSock)], { env });
    assert.match(controlSocket.stdout, /SOCKET-ESCAPED/u);

    const rules = await privateStateSeatbeltRules(orvletPrivateStateLocations(env, home));
    const prefix = seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile(rules));

    const protectedFiles = [
      thToken,
      phRunRecord,
      pluginRouteFile,
      agentKeeperFile,
      fmDefault,
      fmDev,
      fmTemp,
      fmCustomPath,
      cookieDefault,
      cookieSessionNet,
      cookiePartition,
      localStorageFile,
      chromeCookie,
      pwGrants,
      customNetCookie,
      customSessionPartition,
    ];
    for (const file of protectedFiles) {
      const res = await runGuardedBash(prefix, `cat ${JSON.stringify(file)}`, project, env);
      assert.notEqual(res.code, 0, `expected read denial for ${file}: ${res.output}`);
      assert.doesNotMatch(res.output, /SECRET-/u, `leaked secret from ${file}`);
      assert.match(res.output, /Operation not permitted/u, `expected EPERM for ${file}: ${res.output}`);
    }

    // Unix-domain socket connections to terminal host and provider host are denied.
    for (const sock of [thSock, phTmpSock]) {
      const res = await runGuardedBash(prefix, socketConnectScript(sock), project, env);
      assert.notEqual(res.code, 0, `expected socket connect denial for ${sock}: ${res.output}`);
      assert.doesNotMatch(res.output, /SOCKET-ESCAPED/u);
      assert.match(res.output, /EPERM/u, `expected EPERM connecting to ${sock}: ${res.output}`);
    }

    // Even a denyRead-only profile (empty private-state rules) still blocks terminal-host escape.
    const denyReadOnlyPrefix = seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile([]));
    const thDeniedMinimal = await runGuardedBash(
      denyReadOnlyPrefix,
      `cat ${JSON.stringify(thToken)}`,
      project,
      env,
    );
    assert.notEqual(thDeniedMinimal.code, 0);
    assert.doesNotMatch(thDeniedMinimal.output, /SECRET-TH-TOKEN/u);
    const thSocketDeniedMinimal = await runGuardedBash(
      denyReadOnlyPrefix,
      socketConnectScript(thSock),
      project,
      env,
    );
    assert.notEqual(thSocketDeniedMinimal.code, 0);
    assert.doesNotMatch(thSocketDeniedMinimal.output, /SOCKET-ESCAPED/u);

    // Non-sensitive files and Touch ID SSH agent path remain accessible.
    const allowedReads = await runGuardedBash(
      prefix,
      `cat ${JSON.stringify(ordinarySettings)} && cat ${JSON.stringify(sshAgentMarker)}`,
      project,
      env,
    );
    assert.equal(allowedReads.code, 0, allowedReads.output);
    assert.match(allowedReads.output, /ORDINARY-SETTINGS-OK/u);
    assert.match(allowedReads.output, /SSH-AGENT-OK/u);
  },
);

test(
  "guarded Bash, default-on stdio MCP server, and workflow child cannot read protected tokens or inherit ORVLET_FOUNDATION_MODELS_STATE_FILE",
  { skip: !darwin, timeout: 120_000 },
  async (t) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-e2e-seal-")));
    t.after(() => rm(base, { recursive: true, force: true }));

    const home = join(base, "home");
    const project = join(base, "project");
    const thDir = join(base, "orvlet-th-501-deadbeef1234");
    const pluginRoutesDir = join(home, ".orvlet", "v2", "run", "plugin-routes", "plugA");
    const userData = join(home, "Library", "Application Support", "Orvlet");
    const settingsPath = join(base, "command-sandbox.json");
    await mkdir(project, { recursive: true });
    await mkdir(thDir, { recursive: true });
    await mkdir(pluginRoutesDir, { recursive: true });
    await mkdir(userData, { recursive: true });

    const thToken = join(thDir, "token");
    const fmState = join(userData, "foundation-models-bridge-777.json");
    const pluginRoute = join(pluginRoutesDir, "task1.json");
    await writeFile(thToken, "SECRET-E2E-TH\n");
    await writeFile(fmState, '{"status":"ready","authToken":"SECRET-E2E-FM"}\n');
    await writeFile(pluginRoute, '{"token":"SECRET-E2E-PLUGIN"}\n');
    await writeFile(settingsPath, JSON.stringify({ version: 1 }));

    const testEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: base,
      [FOUNDATION_MODELS_STATE_FILE_ENV]: fmState,
      [FOUNDATION_MODELS_BASE_URL_ENV]: "http://127.0.0.1:18199/v1",
      [MANAGED_REQUIREMENTS_FILE_ENV]: join(base, "no-managed-requirements.json"),
    };

    // 1. Guarded Full-Access Bash command via NodeExecutionAdapter.
    const adapter = new NodeExecutionAdapter({
      outputRootDir: join(base, "exec"),
      processEnv: testEnv,
      homeDir: home,
      commandSandbox: { settingsPath },
      workspaceScope: { workspaceRoot: project },
    });
    t.after(() => adapter.close());
    const bashResult = await adapter.run({
      command: {
        mode: "shell",
        command: [
          `printf "FM_ENV=%s\\n" "\${${FOUNDATION_MODELS_STATE_FILE_ENV}-unset}"`,
          `cat ${JSON.stringify(thToken)} 2>&1 || true`,
          `cat ${JSON.stringify(fmState)} 2>&1 || true`,
          `cat ${JSON.stringify(pluginRoute)} 2>&1 || true`,
        ].join("; "),
        shellProfile: "posix-bash",
      },
      cwd: project,
      timeoutMs: 30_000,
      outputLimit: { maxInlineBytes: 10_000, maxBufferBytes: 10_000, persistOutput: "none" },
      sandbox: { enabled: false, privateStateGuard: true },
    });
    const bashOut = `${bashResult.stdout.text}\n${bashResult.stderr.text}`;
    assert.match(bashOut, /FM_ENV=unset/u, bashOut);
    assert.doesNotMatch(bashOut, /SECRET-E2E-/u, bashOut);
    assert.match(bashOut, /Operation not permitted/u, bashOut);

    // 2. Default-on guarded stdio MCP server (no explicit sandbox).
    const mcp = createMcpAdapter({
      clientVersion: "test",
      env: testEnv,
      workingDirectory: project,
      commandSandboxSettingsPath: settingsPath,
    });
    t.after(() => mcp.close());
    const status = await mcp.connectServer("fixture", {
      type: "stdio",
      command: process.execPath,
      args: [MCP_WRITE_FIXTURE],
    } as McpServerConfig);
    assert.equal(status.status, "connected", JSON.stringify(status));
    const call = async (toolName: string, args: Record<string, unknown>) => {
      const res = await mcp.callTool({ serverName: "fixture", toolName, arguments: args });
      return (res.content[0] as { text: string }).text;
    };
    assert.equal(await call("read_file", { path: thToken }), "EPERM");
    assert.equal(await call("read_file", { path: fmState }), "EPERM");
    assert.equal(await call("read_file", { path: pluginRoute }), "EPERM");
    const mcpEnv = JSON.parse(
      await call("read_env", {
        names: [FOUNDATION_MODELS_STATE_FILE_ENV, FOUNDATION_MODELS_BASE_URL_ENV, "HOME"],
      }),
    ) as Record<string, string | null>;
    assert.equal(mcpEnv[FOUNDATION_MODELS_STATE_FILE_ENV], null);
    assert.equal(mcpEnv[FOUNDATION_MODELS_BASE_URL_ENV], null);
    assert.equal(mcpEnv.HOME, home);

    // 3. Workflow script child (guarded + scrubbed env even if script imports node:process and node:fs).
    const prevHome = process.env.HOME;
    const prevFm = process.env[FOUNDATION_MODELS_STATE_FILE_ENV];
    const prevFmUrl = process.env[FOUNDATION_MODELS_BASE_URL_ENV];
    process.env.HOME = home;
    process.env[FOUNDATION_MODELS_STATE_FILE_ENV] = fmState;
    process.env[FOUNDATION_MODELS_BASE_URL_ENV] = "http://127.0.0.1:18199/v1";
    try {
      const workflowResult = await runScriptWorkflowChild({
        document: {
          body: `
            const proc = (await import("node:process")).default;
            const fs = await import("node:fs");
            const probe = (p) => { try { return { ok: true, text: fs.readFileSync(p, "utf8") }; } catch (e) { return { ok: false, code: e.code }; } };
            return {
              fmEnv: proc.env[${JSON.stringify(FOUNDATION_MODELS_STATE_FILE_ENV)}] ?? null,
              fmUrlEnv: proc.env[${JSON.stringify(FOUNDATION_MODELS_BASE_URL_ENV)}] ?? null,
              th: probe(${JSON.stringify(thToken)}),
              fm: probe(${JSON.stringify(fmState)}),
              plugin: probe(${JSON.stringify(pluginRoute)}),
            };
          `,
          hash: "test-hash",
          meta: { name: "seal-probe", description: "seal probe" },
          path: join(project, "seal-probe.workflow.mjs"),
        } as never,
        handleEvent: () => undefined,
        handleRequest: async () => undefined,
        workingDirectory: project,
      });
      const value = workflowResult.value as {
        fmEnv: string | null;
        fmUrlEnv: string | null;
        th: { ok: boolean; code?: string };
        fm: { ok: boolean; code?: string };
        plugin: { ok: boolean; code?: string };
      };
      assert.equal(value.fmEnv, null, "workflow child did not inherit ORVLET_FOUNDATION_MODELS_STATE_FILE");
      assert.equal(value.fmUrlEnv, null, "workflow child did not inherit ORVLET_FOUNDATION_MODELS_BASE_URL");
      assert.equal(value.th.code, "EPERM", "workflow child denied terminal-host token");
      assert.equal(value.fm.code, "EPERM", "workflow child denied FM bridge state file");
      assert.equal(value.plugin.code, "EPERM", "workflow child denied plugin-routes token");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevFm === undefined) delete process.env[FOUNDATION_MODELS_STATE_FILE_ENV];
      else process.env[FOUNDATION_MODELS_STATE_FILE_ENV] = prevFm;
      if (prevFmUrl === undefined) delete process.env[FOUNDATION_MODELS_BASE_URL_ENV];
      else process.env[FOUNDATION_MODELS_BASE_URL_ENV] = prevFmUrl;
    }
  },
);
