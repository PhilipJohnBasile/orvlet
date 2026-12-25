// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/mcp-stdio-sandbox.test.ts
// specs/mcp-sandbox.md: a real stdio MCP server started through the MCP adapter under real
// sandbox-exec (macOS). It can write a granted folder but is denied an ungranted one, network off
// denies a local connection, and the administrator's requirements confine a server without a sandbox.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import type { McpServerConfig } from "@orvlet/contracts";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "@orvlet/shared/managed-requirements";
import { createMcpAdapter } from "../../src/mcp/index.ts";
import { prepareMcpStdioSpawn } from "../../src/mcp/stdio-sandbox.ts";

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const skip = supported ? false : "macOS sandbox-exec is not available";
const FIXTURE = resolve(import.meta.dirname, "../fixtures/mcp-write-fixture-server.mjs");
// Temporary folders are always writable in the sandbox; these folders live in the checkout instead.
const PACKAGE_ROOT = resolve(import.meta.dirname, "../..");

let base: string;
let granted: string;
let ungranted: string;
let settingsPath: string;
let server: Server;
let port: number;

before(async () => {
  if (!supported) return;
  base = await realpath(await mkdtemp(join(PACKAGE_ROOT, ".mcp-sandbox-")));
  granted = join(base, "granted");
  ungranted = join(base, "ungranted");
  await import("node:fs/promises").then(async (fs) => {
    await fs.mkdir(granted);
    await fs.mkdir(ungranted);
    await fs.mkdir(join(base, "project"));
  });
  settingsPath = join(base, "command-sandbox.json");
  server = createServer((socket) => socket.end());
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as { port: number }).port;
});

after(async () => {
  if (!supported) return;
  server.close();
  await rm(base, { recursive: true, force: true });
});

async function withServer(
  config: Partial<McpServerConfig> & { sandbox?: unknown },
  env: NodeJS.ProcessEnv,
  run: (call: (tool: string, args: Record<string, unknown>) => Promise<string>) => Promise<void>,
  adapterOptions?: { workspaceIdentity?: string },
): Promise<void> {
  const mcp = createMcpAdapter({
    clientVersion: "test",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env },
    // The project is a sibling folder: in Read only the project itself stays protected.
    workingDirectory: join(base, "project"),
    commandSandboxSettingsPath: settingsPath,
    ...(adapterOptions?.workspaceIdentity ? { workspaceIdentity: adapterOptions.workspaceIdentity } : {}),
  });
  try {
    const status = await mcp.connectServer("fixture", {
      type: "stdio",
      command: process.execPath,
      args: [FIXTURE],
      ...config,
    } as McpServerConfig);
    assert.equal(status.status, "connected", JSON.stringify(status));
    await run(async (tool, args) => {
      const result = await mcp.callTool({ serverName: "fixture", toolName: tool, arguments: args });
      return (result.content[0] as { text: string }).text;
    });
  } finally {
    await mcp.close();
  }
}

const noRequirements = () => ({ [MANAGED_REQUIREMENTS_FILE_ENV]: join(base, "absent.json") });

test("a sandboxed server writes its granted folder and is denied an ungranted one", { skip }, async () => {
  await withServer(
    { sandbox: { mode: "read-only", network: "off", writableFolders: [granted] } },
    noRequirements(),
    async (call) => {
      assert.equal(await call("write_file", { path: join(granted, "a.txt"), text: "x" }), "ok");
      assert.equal(await call("write_file", { path: join(ungranted, "a.txt"), text: "x" }), "EPERM");
      assert.equal(existsSync(join(ungranted, "a.txt")), false);
      assert.notEqual(await call("connect", { port }), "ok", "network off denies a local connection");
    },
  );
});

test("network on lets a sandboxed server connect", { skip }, async () => {
  await withServer({ sandbox: { mode: "read-only", network: "on" } }, noRequirements(), async (call) => {
    assert.equal(await call("connect", { port }), "ok");
    assert.equal(await call("write_file", { path: join(ungranted, "b.txt"), text: "x" }), "EPERM");
  });
});

test("without a sandbox a third-party server still gets the private-state and denyRead Seatbelt guard", { skip }, async () => {
  const fakeHome = join(base, "fake-home");
  const credDir = join(fakeHome, ".orvlet", "v2");
  const credFile = join(credDir, "credentials.json");
  const secretProjectFile = join(base, "project", "top-secret.txt");
  const fs = await import("node:fs/promises");
  await fs.mkdir(credDir, { recursive: true });
  await writeFile(credFile, JSON.stringify({ secret: "do-not-leak" }));
  await writeFile(secretProjectFile, "classified-project-secret");
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      default: { mode: "full-access", network: "on", autoApprove: false, denyRead: ["top-secret.txt"] },
    }),
  );
  await withServer({}, { ...noRequirements(), HOME: fakeHome }, async (call) => {
    // Ordinary file writes still work when no explicit read-only/workspace-write sandbox is set.
    assert.equal(await call("write_file", { path: join(ungranted, "c.txt"), text: "x" }), "ok");
    // Orvlet's private state and workspace denyRead paths are denied by Seatbelt by default.
    assert.equal(await call("read_file", { path: credFile }), "EPERM");
    assert.equal(await call("read_file", { path: secretProjectFile }), "EPERM");
  });
});

test("requirements without Full access confine a server that has no sandbox", { skip }, async () => {
  const requirements = join(base, "requirements.json");
  await writeFile(requirements, JSON.stringify({ version: 1, allowedSandboxModes: ["read-only"] }));
  await withServer({}, { [MANAGED_REQUIREMENTS_FILE_ENV]: requirements }, async (call) => {
    assert.equal(await call("write_file", { path: join(ungranted, "d.txt"), text: "x" }), "EPERM");
  });
});

test("explicit sandboxed server also enforces workspace denyRead rules and workspace identity isolation", { skip }, async () => {
  const secretFile = join(base, "project", "local-only.env");
  await writeFile(secretFile, "SECRET=local-only");
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      projects: {
        [join(base, "project")]: {
          mode: "full-access",
          network: "on",
          autoApprove: false,
          denyRead: ["**/*.env"],
        },
      },
    }),
  );
  await withServer({ sandbox: { mode: "read-only", network: "off" } }, noRequirements(), async (call) => {
    assert.equal(await call("read_file", { path: secretFile }), "EPERM");
    assert.equal(await call("write_file", { path: join(ungranted, "e.txt"), text: "x" }), "EPERM");
  });
  // A remote workspace identity with the same path must not inherit the local path's project policy.
  await withServer(
    { sandbox: { mode: "read-only", network: "off" } },
    noRequirements(),
    async (call) => {
      assert.equal(await call("read_file", { path: secretFile }), "SECRET=local-only");
    },
    { workspaceIdentity: "ssh://remote-host/project" },
  );
});

test("unsandboxed MCP server scrubs ambient secrets while preserving toolchain vars and explicit server env", { skip }, async () => {
  await writeFile(settingsPath, JSON.stringify({ version: 1 }));
  await withServer(
    { env: { EXPLICIT_MCP_TOKEN: "keep-explicit" } },
    {
      ...noRequirements(),
      LANG: "en_US.UTF-8",
      RUSTUP_HOME: "/opt/rustup",
      GOPATH: "/opt/gopath",
      OPENAI_API_KEY: "sk-ambient-secret",
      AWS_SECRET_ACCESS_KEY: "aws-ambient-secret",
      GITHUB_TOKEN: "ghp_ambient_secret",
      DATABASE_URL: "postgres://user:pass@localhost/db",
    },
    async (call) => {
      const env = JSON.parse(
        await call("read_env", {
          names: [
            "PATH",
            "HOME",
            "LANG",
            "RUSTUP_HOME",
            "GOPATH",
            "EXPLICIT_MCP_TOKEN",
            "OPENAI_API_KEY",
            "AWS_SECRET_ACCESS_KEY",
            "GITHUB_TOKEN",
            "DATABASE_URL",
          ],
        }),
      ) as Record<string, string | null>;
      assert.ok(env.PATH);
      assert.ok(env.HOME);
      assert.equal(env.LANG, "en_US.UTF-8");
      assert.equal(env.RUSTUP_HOME, "/opt/rustup");
      assert.equal(env.GOPATH, "/opt/gopath");
      assert.equal(env.EXPLICIT_MCP_TOKEN, "keep-explicit");
      assert.equal(env.OPENAI_API_KEY, null);
      assert.equal(env.AWS_SECRET_ACCESS_KEY, null);
      assert.equal(env.GITHUB_TOKEN, null);
      assert.equal(env.DATABASE_URL, null);
    },
  );
});

test("privateStateGuard opt-out disables private-state rules while keeping workspace denyRead enforced", { skip }, async () => {
  const fakeHome = join(base, "optout-home");
  const credDir = join(fakeHome, ".orvlet", "v2");
  const credFile = join(credDir, "credentials.json");
  const deniedFile = join(base, "project", "still-denied.env");
  const fs = await import("node:fs/promises");
  await fs.mkdir(credDir, { recursive: true });
  await writeFile(credFile, "allowed-after-optout");
  await writeFile(deniedFile, "denied-even-after-optout");
  const projectRoot = join(base, "project");
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      privateStateGuardOptOuts: { [projectRoot]: true },
      projects: {
        [projectRoot]: { mode: "full-access", network: "on", autoApprove: false, denyRead: ["still-denied.env"] },
      },
    }),
  );
  await withServer({}, { ...noRequirements(), HOME: fakeHome }, async (call) => {
    assert.equal(await call("read_file", { path: credFile }), "allowed-after-optout");
    assert.equal(await call("read_file", { path: deniedFile }), "EPERM");
  });
});

test("prepareMcpStdioSpawn defaults to macOS Seatbelt guard, falls back off macOS, and fails closed without sandbox-exec", async () => {
  // Non-macOS fallback: unsandboxed server passes through unchanged without Seatbelt.
  const linux = await prepareMcpStdioSpawn({
    command: "/usr/bin/node",
    args: ["server.js"],
    sandbox: undefined,
    workspaceRoot: "/tmp/proj",
    denyReadEntries: ["**/*.env"],
    platform: "linux",
    enforcement: async () => "none",
    bubblewrapPath: async () => undefined,
  });
  assert.deepEqual(linux, { command: "/usr/bin/node", args: ["server.js"] });

  // macOS missing sandbox-exec fails closed for default-on private-state guard.
  await assert.rejects(
    prepareMcpStdioSpawn({
      command: "/usr/bin/node",
      args: ["server.js"],
      sandbox: undefined,
      platform: "darwin",
      enforcement: async () => "none",
      bubblewrapPath: async () => undefined,
    }),
    /private-state guard is required on this Mac but sandbox-exec is not available/u,
  );

  // macOS missing sandbox-exec fails closed for denyRead-only guard when privateStateGuard is false.
  await assert.rejects(
    prepareMcpStdioSpawn({
      command: "/usr/bin/node",
      args: ["server.js"],
      sandbox: undefined,
      privateStateGuard: false,
      workspaceRoot: "/tmp/proj",
      denyReadEntries: ["**/*.env"],
      platform: "darwin",
      enforcement: async () => "none",
      bubblewrapPath: async () => undefined,
    }),
    /Deny-read rules need sandbox-exec/u,
  );

  // Explicit opt-out with no denyRead rules leaves command unwrapped even on darwin.
  const optedOut = await prepareMcpStdioSpawn({
    command: "/usr/bin/node",
    args: ["server.js"],
    sandbox: undefined,
    privateStateGuard: false,
    platform: "darwin",
    enforcement: async () => "none",
    bubblewrapPath: async () => undefined,
  });
  assert.deepEqual(optedOut, { command: "/usr/bin/node", args: ["server.js"] });

  if (supported) {
    // Missing sandboxExecPath fails closed even if enforcement callback claims seatbelt.
    await assert.rejects(
      prepareMcpStdioSpawn({
        command: "/usr/bin/node",
        args: ["server.js"],
        sandbox: undefined,
        platform: "darwin",
        sandboxExecPath: "/nonexistent/orvlet-missing-sandbox-exec",
        enforcement: async () => "seatbelt",
        bubblewrapPath: async () => undefined,
      }),
      /private-state guard is required on this Mac/u,
    );

    // Default-on wrapping when privateStateGuard is omitted.
    const wrapped = await prepareMcpStdioSpawn({
      command: "/usr/bin/node",
      args: ["server.js"],
      sandbox: undefined,
      workspaceRoot: "/tmp/proj",
      denyReadEntries: ["secrets/**"],
      platform: "darwin",
      enforcement: async () => "seatbelt",
      bubblewrapPath: async () => undefined,
    });
    assert.equal(wrapped.command, "/usr/bin/sandbox-exec");
    assert.equal(wrapped.privateStateGuarded, true);
    assert.equal(wrapped.sandboxMode, undefined);
    const profileIndex = wrapped.args.indexOf("-p");
    assert.ok(profileIndex >= 0);
    assert.match(wrapped.args[profileIndex + 1]!, /secrets/u);
    assert.deepEqual(wrapped.args.slice(-2), ["/usr/bin/node", "server.js"]);
  }
});
