// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/sandbox-escalation.test.ts
// specs/command-sandbox.md ("Asking to run outside the sandbox") and
// specs/request-permissions-tool.md: a real app, a scripted loopback model, a test approval broker
// and real sandbox-exec (macOS). A Seatbelt denial produces a retry question and the command runs
// outside the sandbox only after Allow; RequestPermissions changes nothing when denied and makes an
// approved folder writable for the rest of that turn only.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { createNodeExecutionAdapter } from "@orvlet/adapters/exec";
import { setCredentialBrokerSecretProvider } from "@orvlet/adapters/sandbox";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { PermissionBrokerRequest, PermissionBrokerResult } from "@orvlet/contracts";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "@orvlet/shared/managed-requirements";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const skip = supported ? false : "macOS sandbox-exec is not available";
// Temporary folders are writable inside the sandbox, so the "outside" folder lives in this checkout
// (below the home folder, which the sandbox does not let commands write).
const PACKAGE_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let settingsPath: string;
let outside: string;
let savedManagedEnv: string | undefined;

before(async () => {
  if (!supported) return;
  // The sandbox store reads managed requirements from the process environment: point it at a
  // file that does not exist so this Mac's own files never apply.
  savedManagedEnv = process.env[MANAGED_REQUIREMENTS_FILE_ENV];
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  process.env[MANAGED_REQUIREMENTS_FILE_ENV] = join(home.home, "absent-requirements.json");
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({
    dbPath: getSessionDbPath(createConfig({ env: home.env })),
  });
  settingsPath = join(home.home, "command-sandbox.json");
  outside = await realpath(await mkdtemp(join(PACKAGE_ROOT, ".sandbox-escalation-")));
});

after(async () => {
  if (!supported) return;
  if (savedManagedEnv === undefined) delete process.env[MANAGED_REQUIREMENTS_FILE_ENV];
  else process.env[MANAGED_REQUIREMENTS_FILE_ENV] = savedManagedEnv;
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
  await rm(outside, { recursive: true, force: true });
});

async function setPolicy(policy: Record<string, unknown>): Promise<void> {
  const workspace = await realpath(home.workspace);
  await writeFile(
    settingsPath,
    JSON.stringify({ version: 1, projects: { [workspace]: policy, [home.workspace]: policy } }),
  );
  // The store keys its cache by modification time; make sure a rewrite is seen.
  await new Promise((done) => setTimeout(done, 20));
}

function broker(answers: Record<string, PermissionBrokerResult["decision"]>) {
  const requests: PermissionBrokerRequest[] = [];
  return {
    requests,
    port: {
      requestPermission: async (request: PermissionBrokerRequest): Promise<PermissionBrokerResult> => {
        requests.push(request);
        const decision = answers[request.toolName] ?? "deny";
        return { decision, reason: decision === "allow" ? "Approved once" : "Denied in the test" };
      },
    },
  };
}

async function app(permissionBroker: ReturnType<typeof broker>["port"]) {
  const workingDirectory = await realpath(home.workspace);
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker,
    executionPort: createNodeExecutionAdapter({
      commandSandbox: { settingsPath, enforcement: "seatbelt" },
      workspaceScope: { workspaceRoot: workingDirectory },
      outputRootDir: join(home.home, "exec"),
    }),
    runtimeConfig: { modelStreaming: "on", workingDirectory, mode: "build" },
  });
}

function bash(id: string, command: string) {
  return { toolCall: { id, name: "Bash", arguments: { command, description: "Write a file" } } };
}

function toolResults(): string {
  return JSON.stringify(model.turnRequests.at(-1));
}

test("a Seatbelt denial asks to retry; Deny keeps the sandbox's answer", { skip, timeout: 120_000 }, async () => {
  await setPolicy({ mode: "workspace-write", network: "off", autoApprove: true, retryOnDenial: true });
  const target = join(outside, "denied.txt");
  model.script.push(bash("call_retry_deny", `echo blocked > '${target}'`), { text: ["Done."] });
  const answers = broker({ SandboxRetry: "deny" });
  const instance = await app(answers.port);
  try {
    const result = await instance.submitPrompt({ text: "write outside" });
    assert.equal(result.response, "Done.");
  } finally {
    await instance.close();
  }
  assert.deepEqual(answers.requests.map((request) => request.toolName), ["SandboxRetry"]);
  assert.equal(answers.requests[0]!.optionsPolicy, "sandbox-escalation");
  assert.equal(existsSync(target), false, "nothing ran outside the sandbox");
  assert.match(toolResults(), /chose not to run this command outside the sandbox/u);
});

test("Allow runs the blocked command once outside the sandbox", { skip, timeout: 120_000 }, async () => {
  await setPolicy({ mode: "workspace-write", network: "off", autoApprove: true, retryOnDenial: true });
  const target = join(outside, "allowed.txt");
  model.script.push(bash("call_retry_allow", `echo retried > '${target}'`), { text: ["Done."] });
  const answers = broker({ SandboxRetry: "allow" });
  const instance = await app(answers.port);
  try {
    await instance.submitPrompt({ text: "write outside" });
  } finally {
    await instance.close();
  }
  assert.deepEqual(answers.requests.map((request) => request.toolName), ["SandboxRetry"]);
  assert.equal(existsSync(target), true);
  assert.match(toolResults(), /allowed running it once without the sandbox/u);
});

test("without the switch a denial never asks and never retries", { skip, timeout: 120_000 }, async () => {
  await setPolicy({ mode: "workspace-write", network: "off", autoApprove: true });
  const target = join(outside, "no-switch.txt");
  model.script.push(bash("call_no_switch", `echo x > '${target}'`), { text: ["Done."] });
  const answers = broker({ SandboxRetry: "allow" });
  const instance = await app(answers.port);
  try {
    await instance.submitPrompt({ text: "write outside" });
  } finally {
    await instance.close();
  }
  assert.deepEqual(answers.requests, []);
  assert.equal(existsSync(target), false);
});

test("RequestPermissions: Deny leaves the sandbox unchanged", { skip, timeout: 120_000 }, async () => {
  await setPolicy({ mode: "workspace-write", network: "off", autoApprove: true });
  const target = join(outside, "request-denied.txt");
  model.script.push(
    {
      toolCall: {
        id: "call_request_deny",
        name: "RequestPermissions",
        arguments: { reason: "The build writes its output there.", writableFolders: [outside] },
      },
    },
    bash("call_after_deny", `echo x > '${target}'`),
    { text: ["Done."] },
  );
  const answers = broker({ RequestPermissions: "deny" });
  const instance = await app(answers.port);
  try {
    await instance.submitPrompt({ text: "build" });
  } finally {
    await instance.close();
  }
  assert.deepEqual(answers.requests.map((request) => request.toolName), ["RequestPermissions"]);
  assert.equal(existsSync(target), false, "the sandboxed write is still denied");
});

test("RequestPermissions: an approved folder is writable for the rest of the turn only", { skip, timeout: 120_000 }, async () => {
  await setPolicy({ mode: "workspace-write", network: "off", autoApprove: true });
  const first = join(outside, "granted.txt");
  const nextTurn = join(outside, "next-turn.txt");
  model.script.push(
    {
      toolCall: {
        id: "call_request_allow",
        name: "RequestPermissions",
        arguments: { reason: "The build writes its output there.", writableFolders: [outside] },
      },
    },
    bash("call_after_allow", `echo granted > '${first}'`),
    { text: ["Done."] },
    bash("call_next_turn", `echo again > '${nextTurn}'`),
    { text: ["Done."] },
  );
  const answers = broker({ RequestPermissions: "allow" });
  const instance = await app(answers.port);
  try {
    await instance.submitPrompt({ text: "build" });
    assert.equal(existsSync(first), true, "the granted folder is writable in the same turn");
    await instance.submitPrompt({ text: "build again" });
    assert.match(toolResults(), /operation not permitted/iu);
  } finally {
    await instance.close();
  }
  assert.equal(existsSync(nextTurn), false, "the grant ended with its turn");
  assert.deepEqual(answers.requests.map((request) => request.toolName), ["RequestPermissions"]);
  assert.equal(answers.requests[0]!.optionsPolicy, "sandbox-escalation");
});

test("RequestPermissions: a background command started in the granted turn does not get the grant", { skip, timeout: 120_000 }, async () => {
  await setPolicy({ mode: "workspace-write", network: "off", autoApprove: true });
  const workspace = await realpath(home.workspace);
  const ran = join(workspace, "background-ran.txt");
  const backgroundTarget = join(outside, "background.txt");
  const foregroundTarget = join(outside, "foreground.txt");
  model.script.push(
    {
      toolCall: {
        id: "call_request_bg",
        name: "RequestPermissions",
        arguments: { reason: "The build writes its output there.", writableFolders: [outside] },
      },
    },
    {
      toolCall: {
        id: "call_background",
        name: "Bash",
        arguments: {
          command: `echo ran > '${ran}'; echo bg > '${backgroundTarget}'`,
          description: "Write in the background",
          run_in_background: true,
        },
      },
    },
    bash("call_foreground", `sleep 1; echo fg > '${foregroundTarget}'`),
    { text: ["Done."] },
  );
  const answers = broker({ RequestPermissions: "allow" });
  const instance = await app(answers.port);
  try {
    await instance.submitPrompt({ text: "build" });
    for (let attempt = 0; attempt < 100 && !existsSync(ran); attempt += 1) {
      await new Promise((done) => setTimeout(done, 50));
    }
  } finally {
    await instance.close();
  }
  assert.equal(existsSync(ran), true, "the background command ran");
  assert.equal(existsSync(backgroundTarget), false, "the background command did not get the turn's grant");
  assert.equal(existsSync(foregroundTarget), true, "a foreground command in the same turn did");
  await rm(ran, { force: true });
});

test("RequestPermissions: an approved host is reachable through the allowlist proxy for the turn", { skip, timeout: 120_000 }, async () => {
  await setPolicy({ mode: "workspace-write", network: "off", autoApprove: true });
  const server = createServer((_request, response) => response.end("local-ok"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const curl = (id: string) => bash(id, `curl -s --max-time 5 '${url}'; echo " exit=$?"`);
  model.script.push(
    curl("call_curl_before"),
    {
      toolCall: {
        id: "call_request_host",
        name: "RequestPermissions",
        arguments: { reason: "Fetch the local test page.", networkHosts: ["127.0.0.1"] },
      },
    },
    curl("call_curl_after"),
    { text: ["Done."] },
  );
  const answers = broker({ RequestPermissions: "allow" });
  const instance = await app(answers.port);
  try {
    await instance.submitPrompt({ text: "fetch" });
  } finally {
    await instance.close();
    server.close();
  }
  const messages = (model.turnRequests.at(-1) as { messages: { role: string; tool_call_id?: string; content?: unknown }[] }).messages;
  const resultOf = (id: string) => JSON.stringify(messages.find((message) => message.tool_call_id === id)?.content);
  assert.doesNotMatch(resultOf("call_curl_before"), /local-ok/u, "network off blocks the request");
  assert.match(resultOf("call_request_host"), /granted/u);
  assert.match(resultOf("call_curl_after"), /local-ok exit=0/u);
});

test("RequestPermissions refuses a folder that contains the home folder without asking", { skip, timeout: 120_000 }, async () => {
  await setPolicy({ mode: "workspace-write", network: "off", autoApprove: true });
  model.script.push(
    {
      toolCall: {
        id: "call_request_root",
        name: "RequestPermissions",
        arguments: { reason: "Everything.", writableFolders: ["/"] },
      },
    },
    { text: ["Done."] },
  );
  const answers = broker({ RequestPermissions: "allow" });
  const instance = await app(answers.port);
  try {
    await instance.submitPrompt({ text: "grant everything" });
  } finally {
    await instance.close();
  }
  assert.deepEqual(answers.requests, [], "the user is not asked for a refused request");
  assert.match(toolResults(), /refused/u);
});

test("an administrator who does not allow Full access blocks the retry and the escape", { skip, timeout: 120_000 }, async () => {
  const requirements = join(home.home, "managed-requirements.json");
  await writeFile(
    requirements,
    JSON.stringify({ version: 1, allowedSandboxModes: ["read-only", "workspace-write"] }),
  );
  process.env[MANAGED_REQUIREMENTS_FILE_ENV] = requirements;
  try {
    await setPolicy({ mode: "workspace-write", network: "off", autoApprove: true, retryOnDenial: true });
    const target = join(outside, "managed.txt");
    model.script.push(
      bash("call_managed", `echo x > '${target}'`),
      {
        toolCall: {
          id: "call_managed_escape",
          name: "Bash",
          arguments: { command: `echo x > '${target}'`, dangerouslyDisableSandbox: true, description: "Escape" },
        },
      },
      { text: ["Done."] },
    );
    const answers = broker({ SandboxRetry: "allow", Bash: "allow" });
    const instance = await app(answers.port);
    try {
      await instance.submitPrompt({ text: "write outside" });
    } finally {
      await instance.close();
    }
    assert.equal(answers.requests.some((request) => request.toolName === "SandboxRetry"), false);
    assert.equal(existsSync(target), false);
    assert.match(toolResults(), /administrator doesn't allow running commands outside the command sandbox/u);
  } finally {
    process.env[MANAGED_REQUIREMENTS_FILE_ENV] = join(home.home, "absent-requirements.json");
  }
});

test("a credential broker in the policy reaches the Bash command as a URL, never as the secret", { skip, timeout: 120_000 }, async () => {
  const headers: string[] = [];
  const service = createServer((request, response) => {
    headers.push(String(request.headers.authorization));
    response.end("tracker-ok");
  });
  await new Promise<void>((done) => service.listen(0, "127.0.0.1", done));
  const port = (service.address() as { port: number }).port;
  setCredentialBrokerSecretProvider(async (name) => (name === "tracker" ? "tok-broker-5150" : undefined));
  await setPolicy({
    mode: "workspace-write",
    network: "allowlist",
    autoApprove: true,
    credentialBrokers: [{ name: "tracker", url: `http://127.0.0.1:${port}/api` }],
  });
  model.script.push(
    bash("call_broker", 'curl -s "$ORVLET_BROKER_TRACKER_URL/issues"; echo; env | grep -c tok-broker || true'),
    { text: ["Done."] },
  );
  const instance = await app(broker({ Bash: "allow" }).port);
  try {
    await instance.submitPrompt({ text: "list issues" });
  } finally {
    await instance.close();
    service.close();
    setCredentialBrokerSecretProvider(undefined);
  }
  const result = toolResults();
  assert.match(result, /tracker-ok/u);
  assert.doesNotMatch(result, /tok-broker-5150/u, "the secret is not in the tool result sent to the model");
  assert.deepEqual(headers, ["Bearer tok-broker-5150"]);
});
