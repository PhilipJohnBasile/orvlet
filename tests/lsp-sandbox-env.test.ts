// Run with: pnpm exec tsx --test tests/lsp-sandbox-env.test.ts
// specs/lsp.md: both editor and agent language servers scrub inherited secrets through
// shell-environment-policy and launch under Orvlet's deny-only macOS Seatbelt private-state
// and workspace denyRead guard (falling back off macOS, failing closed if sandbox-exec is absent).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildLspProcessEnv, prepareLspProcessLaunch } from "../apps/orvlet-cli/packages/adapters/src/lsp/launch.ts";
import { LspServerPool, disposeLspServerPool } from "../apps/orvlet-cli/packages/adapters/src/lsp/index.ts";
import { buildEditorServerEnv } from "../packages/services/src/language-servers/editorServerConnection.ts";
import { EditorServerPool } from "../packages/services/src/language-servers/editorServerPool.ts";

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

const AMBIENT_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/bin:/bin",
  HOME: "/Users/example",
  LANG: "en_US.UTF-8",
  RUSTUP_HOME: "/Users/example/.rustup",
  CARGO_HOME: "/Users/example/.cargo",
  GOPATH: "/Users/example/go",
  VIRTUAL_ENV: "/Users/example/.venv",
  DEVELOPER_DIR: "/Applications/Xcode.app/Contents/Developer",
  OPENAI_API_KEY: "sk-secret-openai",
  ANTHROPIC_API_KEY: "sk-ant-secret",
  AWS_SECRET_ACCESS_KEY: "aws-secret",
  GITHUB_TOKEN: "ghp_secret",
  DATABASE_URL: "postgres://user:pass@localhost/db",
  ORVLET_INTERNAL_TOKEN: "internal",
  ORVLET_SERVER_AUTH_TOKEN: "server-auth-secret",
  ORVLET_FOUNDATION_MODELS_STATE_FILE: "/Users/example/Library/Application Support/Orvlet/foundation-models-bridge-1.json",
  ORVLET_FOUNDATION_MODELS_BASE_URL: "http://127.0.0.1:18090/v1",
  DROP_BY_POLICY: "should-be-excluded",
};

test("agent LSP env builder scrubs ambient secrets while preserving PATH, HOME, LANG, toolchain vars, policy set and explicit spec.env", () => {
  const env = buildLspProcessEnv(
    AMBIENT_ENV,
    { RUST_LOG: "warn", EXPLICIT_LSP_TOKEN: "allowed-explicit" },
    { inherit: "all", exclude: ["DROP_BY_POLICY"], set: { POLICY_VAR: "from-policy" } },
  );
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.equal(env.HOME, "/Users/example");
  assert.equal(env.LANG, "en_US.UTF-8");
  assert.equal(env.RUSTUP_HOME, "/Users/example/.rustup");
  assert.equal(env.CARGO_HOME, "/Users/example/.cargo");
  assert.equal(env.GOPATH, "/Users/example/go");
  assert.equal(env.VIRTUAL_ENV, "/Users/example/.venv");
  assert.equal(env.DEVELOPER_DIR, "/Applications/Xcode.app/Contents/Developer");
  assert.equal(env.POLICY_VAR, "from-policy");
  assert.equal(env.RUST_LOG, "warn");
  assert.equal(env.EXPLICIT_LSP_TOKEN, "allowed-explicit");
  assert.equal(env.DROP_BY_POLICY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(env.ORVLET_INTERNAL_TOKEN, undefined);
  assert.equal(env.ORVLET_SERVER_AUTH_TOKEN, undefined);
  assert.equal(env.ORVLET_FOUNDATION_MODELS_STATE_FILE, undefined);
  assert.equal(env.ORVLET_FOUNDATION_MODELS_BASE_URL, undefined);
});

test("editor LSP env builder scrubs ambient secrets while preserving executable directory on PATH, toolchain vars and explicit spec.env", () => {
  const env = buildEditorServerEnv(
    AMBIENT_ENV,
    "/opt/homebrew/bin/typescript-language-server",
    { TS_LSP_TOKEN: "explicit-editor-token" },
    { inherit: "all", exclude: ["DROP_BY_POLICY"], set: { EDITOR_POLICY_VAR: "set-value" } },
  );
  assert.ok(env.PATH?.startsWith("/opt/homebrew/bin:"), `executable dir added to PATH: ${env.PATH}`);
  assert.equal(env.HOME, "/Users/example");
  assert.equal(env.LANG, "en_US.UTF-8");
  assert.equal(env.RUSTUP_HOME, "/Users/example/.rustup");
  assert.equal(env.CARGO_HOME, "/Users/example/.cargo");
  assert.equal(env.GOPATH, "/Users/example/go");
  assert.equal(env.VIRTUAL_ENV, "/Users/example/.venv");
  assert.equal(env.EDITOR_POLICY_VAR, "set-value");
  assert.equal(env.TS_LSP_TOKEN, "explicit-editor-token");
  assert.equal(env.DROP_BY_POLICY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(env.ORVLET_INTERNAL_TOKEN, undefined);
  assert.equal(env.ORVLET_SERVER_AUTH_TOKEN, undefined);
  assert.equal(env.ORVLET_FOUNDATION_MODELS_STATE_FILE, undefined);
  assert.equal(env.ORVLET_FOUNDATION_MODELS_BASE_URL, undefined);
});

test("agent LSP launch falls back cleanly off macOS and fails closed on macOS when sandbox-exec is absent", async () => {
  const linux = await prepareLspProcessLaunch({
    serverName: "rust-analyzer",
    commandPath: "/usr/local/bin/rust-analyzer",
    args: ["--stdio"],
    env: AMBIENT_ENV,
    useGuard: true,
    workspaceRoot: "/tmp/project",
    denyReadEntries: ["**/*.env"],
    platform: "linux",
  });
  assert.deepEqual(linux, { file: "/usr/local/bin/rust-analyzer", args: ["--stdio"] });

  await assert.rejects(
    prepareLspProcessLaunch({
      serverName: "rust-analyzer",
      commandPath: "/usr/local/bin/rust-analyzer",
      args: ["--stdio"],
      env: AMBIENT_ENV,
      useGuard: true,
      workspaceRoot: "/tmp/project",
      platform: "darwin",
      sandboxExecPath: "/nonexistent/orvlet-missing-sandbox-exec",
    }),
    /private-state guard is required on this Mac/u,
  );

  await assert.rejects(
    prepareLspProcessLaunch({
      serverName: "rust-analyzer",
      commandPath: "/usr/local/bin/rust-analyzer",
      args: ["--stdio"],
      env: AMBIENT_ENV,
      useGuard: true,
      workspaceRoot: "/tmp/project",
      privateStateGuard: false,
      denyReadEntries: ["**/*.env"],
      platform: "darwin",
      sandboxExecPath: "/nonexistent/orvlet-missing-sandbox-exec",
    }),
    /Deny-read rules need sandbox-exec/u,
  );
});

test("agent LSP launch wraps with macOS Seatbelt private-state and workspace denyRead guard", { skip: !supported }, async () => {
  const launch = await prepareLspProcessLaunch({
    serverName: "typescript-language-server",
    commandPath: "/usr/local/bin/typescript-language-server",
    args: ["--stdio"],
    env: process.env,
    useGuard: true,
    workspaceRoot: "/tmp/lsp-project",
    denyReadEntries: ["**/*.env", "secrets/**"],
  });
  assert.equal(launch.file, "/usr/bin/sandbox-exec");
  const profileIndex = launch.args.indexOf("-p");
  assert.ok(profileIndex >= 0);
  const profile = launch.args[profileIndex + 1]!;
  assert.match(profile, /secrets/u);
  assert.deepEqual(launch.args.slice(-2), ["/usr/local/bin/typescript-language-server", "--stdio"]);

  // Opt-out with no denyRead leaves launch unwrapped.
  const optedOut = await prepareLspProcessLaunch({
    serverName: "sourcekit-lsp",
    commandPath: "/usr/bin/sourcekit-lsp",
    args: [],
    env: process.env,
    useGuard: true,
    privateStateGuard: false,
    offline: false,
  });
  assert.deepEqual(optedOut, { file: "/usr/bin/sourcekit-lsp", args: [] });
});

async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.equal(existsSync(path), true, `expected ${path} to be created`);
}

function makeProbeLspScript(input: {
  credFile: string;
  deniedGlobFile: string;
  deniedExactFile: string;
  allowedFile: string;
  reportFile: string;
}): string {
  return `#!${process.execPath}
const fs = require("node:fs");
function tryRead(filePath) {
  try {
    return { ok: true, text: fs.readFileSync(filePath, "utf8") };
  } catch (error) {
    return { ok: false, code: error.code || String(error) };
  }
}
fs.writeFileSync(${JSON.stringify(input.reportFile)}, JSON.stringify({
  cred: tryRead(${JSON.stringify(input.credFile)}),
  deniedGlob: tryRead(${JSON.stringify(input.deniedGlobFile)}),
  deniedExact: tryRead(${JSON.stringify(input.deniedExactFile)}),
  allowed: tryRead(${JSON.stringify(input.allowedFile)}),
  openai: process.env.OPENAI_API_KEY ?? null,
  aws: process.env.AWS_SECRET_ACCESS_KEY ?? null,
  github: process.env.GITHUB_TOKEN ?? null,
  rustup: process.env.RUSTUP_HOME ?? null,
  gopath: process.env.GOPATH ?? null,
  policySet: process.env.WORKSPACE_POLICY_VAR ?? null,
  explicit: process.env.LSP_EXPLICIT_VAR ?? null,
}));
let buffer = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const sep = buffer.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const match = /Content-Length:\\s*(\\d+)/iu.exec(buffer.subarray(0, sep).toString("ascii"));
    if (!match) return;
    const len = Number(match[1]);
    if (buffer.length < sep + 4 + len) return;
    const msg = JSON.parse(buffer.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buffer = buffer.subarray(sep + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { hoverProvider: true } } });
    } else if (msg.method === "textDocument/hover") {
      send({ jsonrpc: "2.0", id: msg.id, result: { contents: "ok" } });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`;
}

test("editor LSP server scrubs secrets and denies Orvlet private state and workspace denyRead under Seatbelt", { skip: !supported }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-editor-lsp-guard-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const fakeHome = join(root, "home");
  const credDir = join(fakeHome, ".orvlet", "v2");
  const credFile = join(credDir, "credentials.json");
  const settingsPath = join(fakeHome, ".orvlet", "cli", "command-sandbox.json");
  const deniedGlobFile = join(workspace, "config", "prod.env");
  const deniedExactFile = join(workspace, "secrets", "token.txt");
  const allowedFile = join(workspace, "index.ts");
  const reportFile = join(root, "editor-lsp-report.json");
  const serverScript = join(root, "fake-editor-lsp.cjs");
  await mkdir(join(workspace, "config"), { recursive: true });
  await mkdir(join(workspace, "secrets"), { recursive: true });
  await mkdir(credDir, { recursive: true });
  await mkdir(join(fakeHome, ".orvlet", "cli"), { recursive: true });
  await writeFile(allowedFile, "export const x = 1;\n");
  await writeFile(deniedGlobFile, "DB_PASS=classified\n");
  await writeFile(deniedExactFile, "SECRET_TOKEN=classified\n");
  await writeFile(credFile, JSON.stringify({ secret: "do-not-read" }));
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      projects: {
        [workspace]: {
          mode: "full-access",
          network: "on",
          autoApprove: false,
          denyRead: ["**/*.env", deniedExactFile],
          environment: { inherit: "all", set: { WORKSPACE_POLICY_VAR: "from-workspace-policy" } },
        },
      },
    }),
  );
  await writeFile(
    serverScript,
    makeProbeLspScript({ credFile, deniedGlobFile, deniedExactFile, allowedFile, reportFile }),
    { mode: 0o755 },
  );

  const makeTable = () =>
    ({
      resolve: async () => ({
        merged: {
          byExtension: new Map([
            [
              ".ts",
              {
                name: "fake-ts-lsp",
                command: serverScript,
                args: [],
                env: { LSP_EXPLICIT_VAR: "kept" },
                extensionToLanguage: { ".ts": "typescript" },
                maxRestarts: 2,
                startupTimeout: 5000,
              },
            ],
          ]),
          servers: [],
          postEditDiagnostics: false,
          idleTimeoutMs: 60_000,
          warnings: [],
        },
        disabledByUser: new Set(),
      }),
    }) as never;

  const baseEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: fakeHome,
    TMPDIR: process.env.TMPDIR,
    RUSTUP_HOME: "/opt/rustup",
    GOPATH: "/opt/gopath",
    OPENAI_API_KEY: "sk-must-be-scrubbed",
    AWS_SECRET_ACCESS_KEY: "aws-must-be-scrubbed",
    GITHUB_TOKEN: "ghp_must_be_scrubbed",
  };

  const pool = new EditorServerPool({
    env: baseEnv,
    isFolderTrusted: async () => true,
    table: makeTable(),
    commandSandboxSettingsPath: settingsPath,
  });
  t.after(() => pool.dispose());

  const result = await pool.connect({
    clientId: "editor-1",
    workspacePath: workspace,
    filePath: allowedFile,
  });
  assert.equal(result.status, "ready", JSON.stringify(result));

  await waitForFile(reportFile);
  const report = JSON.parse(await readFile(reportFile, "utf8")) as {
    cred: { ok: boolean; code?: string };
    deniedGlob: { ok: boolean; code?: string };
    deniedExact: { ok: boolean; code?: string };
    allowed: { ok: boolean; text?: string };
    openai: string | null;
    aws: string | null;
    github: string | null;
    rustup: string | null;
    gopath: string | null;
    policySet: string | null;
    explicit: string | null;
  };
  assert.equal(report.cred.code, "EPERM", "Seatbelt private-state guard denied reading credentials.json");
  assert.equal(report.deniedGlob.code, "EPERM", "Seatbelt denyRead glob denied reading prod.env");
  assert.equal(report.deniedExact.code, "EPERM", "Seatbelt denyRead exact path denied reading token.txt");
  assert.equal(report.allowed.ok, true, "normal workspace files stay readable");
  assert.equal(report.openai, null);
  assert.equal(report.aws, null);
  assert.equal(report.github, null);
  assert.equal(report.rustup, "/opt/rustup");
  assert.equal(report.gopath, "/opt/gopath");
  assert.equal(report.policySet, "from-workspace-policy");
  assert.equal(report.explicit, "kept");

  // Missing sandbox-exec on macOS fails closed without spawning.
  const missingSeatbeltPool = new EditorServerPool({
    env: baseEnv,
    isFolderTrusted: async () => true,
    table: makeTable(),
    commandSandboxSettingsPath: settingsPath,
    platform: "darwin",
    sandboxExecPath: "/nonexistent/orvlet-missing-sandbox-exec",
  });
  t.after(() => missingSeatbeltPool.dispose());
  const failed = await missingSeatbeltPool.connect({
    clientId: "editor-2",
    workspacePath: workspace,
    filePath: allowedFile,
  });
  assert.equal(failed.status, "failed");
  assert.match(failed.message, /sandbox-exec is not available/u);

  // Non-macOS fallback launches unwrapped while still scrubbing ambient secrets.
  const linuxReport = join(root, "editor-lsp-linux-report.json");
  const linuxScript = join(root, "fake-editor-lsp-linux.cjs");
  await writeFile(
    linuxScript,
    makeProbeLspScript({ credFile, deniedGlobFile, deniedExactFile, allowedFile, reportFile: linuxReport }),
    { mode: 0o755 },
  );
  const linuxPool = new EditorServerPool({
    env: baseEnv,
    isFolderTrusted: async () => true,
    table: {
      resolve: async () => ({
        merged: {
          byExtension: new Map([
            [
              ".ts",
              {
                name: "fake-ts-lsp",
                command: linuxScript,
                args: [],
                env: { LSP_EXPLICIT_VAR: "kept-linux" },
                extensionToLanguage: { ".ts": "typescript" },
                maxRestarts: 2,
                startupTimeout: 5000,
              },
            ],
          ]),
          servers: [],
          postEditDiagnostics: false,
          idleTimeoutMs: 60_000,
          warnings: [],
        },
        disabledByUser: new Set(),
      }),
    } as never,
    commandSandboxSettingsPath: settingsPath,
    platform: "linux",
  });
  t.after(() => linuxPool.dispose());
  const linuxRes = await linuxPool.connect({
    clientId: "editor-linux",
    workspacePath: workspace,
    filePath: allowedFile,
  });
  assert.equal(linuxRes.status, "ready", JSON.stringify(linuxRes));
  await waitForFile(linuxReport);
  const parsedLinux = JSON.parse(await readFile(linuxReport, "utf8")) as {
    openai: string | null;
    aws: string | null;
    rustup: string | null;
    explicit: string | null;
  };
  assert.equal(parsedLinux.openai, null, "env scrubbing still runs off macOS");
  assert.equal(parsedLinux.aws, null);
  assert.equal(parsedLinux.rustup, "/opt/rustup");
  assert.equal(parsedLinux.explicit, "kept-linux");
});

test("agent LSP pool scrubs secrets and denies Orvlet private state and workspace denyRead under Seatbelt", { skip: !supported }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-agent-lsp-guard-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const fakeHome = join(root, "home");
  const credDir = join(fakeHome, ".orvlet", "v2");
  const credFile = join(credDir, "credentials.json");
  const settingsPath = join(fakeHome, ".orvlet", "cli", "command-sandbox.json");
  const userConfigPath = join(fakeHome, ".orvlet", "lsp.json");
  const deniedGlobFile = join(workspace, ".env");
  const deniedExactFile = join(workspace, "private.key");
  const allowedFile = join(workspace, "main.probe");
  const reportFile = join(root, "agent-lsp-report.json");
  const serverScript = join(root, "fake-agent-lsp.cjs");
  await mkdir(workspace, { recursive: true });
  await mkdir(credDir, { recursive: true });
  await mkdir(join(fakeHome, ".orvlet", "cli"), { recursive: true });
  await writeFile(allowedFile, "const ok = 1;\n");
  await writeFile(deniedGlobFile, "SECRET=agent-denied\n");
  await writeFile(deniedExactFile, "KEY=agent-denied\n");
  await writeFile(credFile, JSON.stringify({ secret: "do-not-read-agent" }));
  await writeFile(
    serverScript,
    makeProbeLspScript({ credFile, deniedGlobFile, deniedExactFile, allowedFile, reportFile }),
    { mode: 0o755 },
  );
  await writeFile(
    userConfigPath,
    JSON.stringify({
      servers: {
        probe: {
          command: serverScript,
          args: [],
          extensionToLanguage: { ".probe": "probe" },
          env: { LSP_EXPLICIT_VAR: "agent-explicit" },
        },
      },
    }),
  );
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      projects: {
        [workspace]: {
          mode: "full-access",
          network: "on",
          autoApprove: false,
          denyRead: ["**/*.env", deniedExactFile],
          environment: { inherit: "all", set: { WORKSPACE_POLICY_VAR: "agent-workspace-policy" } },
        },
      },
    }),
  );

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: fakeHome,
    TMPDIR: process.env.TMPDIR,
    RUSTUP_HOME: "/opt/agent-rustup",
    GOPATH: "/opt/agent-gopath",
    OPENAI_API_KEY: "sk-agent-secret",
    AWS_SECRET_ACCESS_KEY: "aws-agent-secret",
    GITHUB_TOKEN: "ghp_agent_secret",
  };
  const pool = new LspServerPool({
    userConfigPath,
    env,
    searchDirectories: [],
    commandSandboxSettingsPath: settingsPath,
  });
  t.after(() => disposeLspServerPool(pool));

  const lease = pool.acquire();
  const hover = await lease.hover({
    workspace: { workspaceRoot: workspace },
    filePath: allowedFile,
    line: 1,
    character: 1,
  });
  assert.equal(hover.status, "ok", JSON.stringify(hover));
  await waitForFile(reportFile);
  const report = JSON.parse(await readFile(reportFile, "utf8")) as {
    cred: { ok: boolean; code?: string };
    deniedGlob: { ok: boolean; code?: string };
    deniedExact: { ok: boolean; code?: string };
    allowed: { ok: boolean; text?: string };
    openai: string | null;
    aws: string | null;
    github: string | null;
    rustup: string | null;
    gopath: string | null;
    policySet: string | null;
    explicit: string | null;
  };
  assert.equal(report.cred.code, "EPERM", "agent LSP denied reading credentials.json");
  assert.equal(report.deniedGlob.code, "EPERM", "agent LSP denied reading .env");
  assert.equal(report.deniedExact.code, "EPERM", "agent LSP denied reading private.key");
  assert.equal(report.allowed.ok, true, "agent LSP can still read allowed workspace files");
  assert.equal(report.openai, null);
  assert.equal(report.aws, null);
  assert.equal(report.github, null);
  assert.equal(report.rustup, "/opt/agent-rustup");
  assert.equal(report.gopath, "/opt/agent-gopath");
  assert.equal(report.policySet, "agent-workspace-policy");
  assert.equal(report.explicit, "agent-explicit");
  await lease.release();

  // Missing sandbox-exec on macOS fails closed in LspServerPool too.
  const failingPool = new LspServerPool({
    userConfigPath,
    env,
    searchDirectories: [],
    commandSandboxSettingsPath: settingsPath,
    platform: "darwin",
    sandboxExecPath: "/nonexistent/orvlet-missing-sandbox-exec",
  });
  t.after(() => disposeLspServerPool(failingPool));
  const failLease = failingPool.acquire();
  const failedHover = await failLease.hover({
    workspace: { workspaceRoot: workspace },
    filePath: allowedFile,
    line: 1,
    character: 1,
  });
  assert.equal(failedHover.status, "failed");
  assert.match(failedHover.message, /sandbox-exec is not available/u);
  await failLease.release();
});
