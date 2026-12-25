// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/ssh-remote-session.test.ts
// SSH remote workspaces against a real OpenSSH server: the test starts /usr/sbin/sshd unprivileged
// on 127.0.0.1 (a high port, its own host key, authorized key and a scratch HOME set for the session
// with SetEnv, so nothing touches ~/.ssh or ~/.orvlet), then connects with the desktop's own remote
// path (createRemoteBackend + connectRemote): detect the host, deploy this branch's remote asset
// release (packages/desktop/remote-assets, built with `pnpm prepare:remote-assets`) over SFTP, start
// the remote server, handshake, and use its services: files, Git and an agent task answered by a
// scripted model on 127.0.0.1. Opt-in (ORVLET_TEST_SSHD=1) because it needs the built remote assets.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { RemoteConnection } from "../packages/server/src/remote/connect.ts";

// The desktop build defines the app version; the remote release is keyed by it.
// The remote release is keyed by the current release identity, read from the root manifest.
const RELEASE_VERSION = (
  await import("../scripts/release-version.mjs")
).resolveReleaseIdentity(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).appVersion as string;
(globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = RELEASE_VERSION;
const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
const { connectRemote } = await import("../packages/server/src/remote/connect.ts");
const { SshKnownHosts } = await import("../packages/shared/src/node.ts");

const exec = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const RELEASE_DIR = join(REPO_ROOT, "packages", "desktop", "remote-assets", "releases", RELEASE_VERSION);
const enabled = process.env.ORVLET_TEST_SSHD === "1" && existsSync("/usr/sbin/sshd") && existsSync(RELEASE_DIR);

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

interface Sshd {
  dir: string;
  port: number;
  home: string;
  clientKey: string;
  process: ChildProcess;
  stop(): Promise<void>;
}

async function startSshd(): Promise<Sshd> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-sshd-")));
  const home = join(dir, "remote-home");
  await mkdir(home, { recursive: true });
  await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "host_ed25519")]);
  await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "client_ed25519")]);
  await writeFile(join(dir, "authorized_keys"), await readFile(join(dir, "client_ed25519.pub")), { mode: 0o600 });
  const port = await freePort();
  await writeFile(
    join(dir, "sshd_config"),
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${join(dir, "host_ed25519")}`,
      `PidFile ${join(dir, "sshd.pid")}`,
      `AuthorizedKeysFile ${join(dir, "authorized_keys")}`,
      "PubkeyAuthentication yes",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "StrictModes no",
      "Subsystem sftp /usr/libexec/sftp-server",
      `SetEnv HOME=${home} ZDOTDIR=${home} HISTFILE=${home}/.shell_history`,
      "",
    ].join("\n"),
  );
  const child = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", join(dir, "sshd_config")], { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  child.stderr!.on("data", (chunk: Buffer) => (log += chunk.toString("utf8")));
  for (let attempt = 0; attempt < 50 && !log.includes("Server listening"); attempt += 1) {
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.match(log, /Server listening on 127\.0\.0\.1/u, log);
  return {
    dir,
    port,
    home,
    clientKey: join(dir, "client_ed25519"),
    process: child,
    stop: async () => {
      child.kill("SIGTERM");
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** A scripted OpenAI-compatible model on 127.0.0.1 (reachable from the "remote" host, which is this Mac). */
async function startModel() {
  const prompts: string[] = [];
  const server = createHttpServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      if (!String(request.url).includes("/chat/completions")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
        return;
      }
      const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
      if (offersTools) prompts.push(JSON.stringify(body.messages));
      const text = offersTools ? "Answer from the remote agent." : "Remote title";
      const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
      const lastUser = JSON.stringify(messages.filter((message) => message.role === "user").at(-1)?.content ?? "");
      const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
      const toolCalls = messages.slice(lastUserIndex + 1).filter((message) => message.role === "tool").length;
      if (offersTools && lastUser.includes("[[RUN-TOOLS]]") && toolCalls < 2) {
        // Ask for a shell command, then a file write, in the remote workspace.
        const call =
          toolCalls === 0
            ? { name: "Bash", arguments: { command: "uname -s > uname.txt && pwd > where.txt", description: "Record the host" } }
            : { name: "Write", arguments: { file_path: "remote-note.txt", content: "written by the remote agent\n" } };
        response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${toolCalls + 1}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    })();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as { port: number }).port,
    prompts,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

test("connect, deploy and use a real SSH remote workspace", { skip: !enabled, timeout: 300_000 }, async () => {
  const sshd = await startSshd();
  const model = await startModel();
  // The remote user's provider configuration (in the SSH session's HOME): a local model.
  await mkdir(join(sshd.home, ".orvlet", "v2"), { recursive: true });
  await writeFile(
    join(sshd.home, ".orvlet", "v2", "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "fixture",
              templateId: "local-openai-compatible",
              providerName: "Fixture",
              enabled: true,
              config: {
                group: "standard-personal",
                access: { type: "api-key" },
                api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${model.port}/v1` },
                personalModelIds: ["fixture-model"],
              },
            },
          ],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
      },
    }),
  );
  // Never offer the user's SSH agent keys to the test server.
  const savedAgent = process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AUTH_SOCK;
  let connection: RemoteConnection | undefined;
  try {
    const workspace = join(sshd.home, "project");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "README.md"), "# Remote project\n");
    await exec("git", ["init", "-q", "-b", "main"], { cwd: workspace });
    // The host key is verified (specs/ssh-host-key-verification.md): this test answers the
    // unknown-host prompt with the server's real fingerprint and keeps the store in the scratch folder.
    const { stdout: fingerprintLine } = await exec("ssh-keygen", ["-l", "-E", "sha256", "-f", join(sshd.dir, "host_ed25519.pub")]);
    const fingerprint = fingerprintLine.split(/\s+/u)[1]!;
    const backend = await createRemoteBackend(
      {
        kind: "ssh",
        host: "127.0.0.1",
        port: sshd.port,
        username: userInfo().username,
        privateKeyPath: sshd.clientKey,
        confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint }],
      },
      { hostKeys: { knownHosts: new SshKnownHosts({ orvletStorePath: join(sshd.dir, "orvlet-known_hosts"), readOnlyFiles: [] }) } },
    );
    connection = await connectRemote(backend, { localAssetReleaseDir: RELEASE_DIR, clientId: "ssh-test" });
    const { services } = connection;

    // Deployed into the session HOME, not the user's.
    assert.ok(existsSync(join(sshd.home, ".orvlet", "server")), "the server was installed under the SSH session's HOME");

    const entries = await services.fileService.readdir({ path: workspace });
    assert.ok(entries.some((entry: { name: string }) => entry.name === "README.md"), JSON.stringify(entries));
    const text = await services.fileService.readTextFile({ path: join(workspace, "README.md") });
    assert.match(JSON.stringify(text), /Remote project/u);
    const repository = await services.gitService.getWorkspaceRepositoryInfo({ workspacePath: workspace });
    assert.match(JSON.stringify(repository), /main/u);

    // Terminal I/O and PTY size belong to the remote Host behind the existing service contract.
    const terminalService = services.terminalService;
    const shell = await terminalService.create({ cols: 80, rows: 24, cwd: workspace });
    let terminalOutput = "";
    const terminalSubscription = terminalService.onDynamicData(shell.id)((chunk) => {
      terminalOutput += chunk;
    });
    try {
      // The PTY echoes each typed command line, so the marker is printed from two arguments: the
      // echo shows them apart and only the shell's output contains the joined marker.
      const printMarker = (prefix: string) => {
        const nonce = randomUUID().replaceAll("-", "");
        return { marker: `${prefix}${nonce}`, command: `printf '%s%s\\n' ${prefix} ${nonce}` };
      };
      const first = printMarker("ORVLET_SSH_TERMINAL_");
      await terminalService.write({ id: shell.id, data: `${first.command}\n` });
      const waitForMarker = async (expected: string) => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline && !terminalOutput.includes(expected)) {
          await new Promise((done) => setTimeout(done, 25));
        }
        assert.ok(
          terminalOutput.includes(expected),
          `remote terminal did not print ${expected}: ${terminalOutput.slice(-2000)}`,
        );
      };
      await waitForMarker(first.marker);
      await terminalService.resize({ id: shell.id, cols: 100, rows: 40 });
      const resized = printMarker("ORVLET_SSH_TERMINAL_RESIZED_");
      await terminalService.write({ id: shell.id, data: `stty size; ${resized.command}\n` });
      await waitForMarker(resized.marker);
      assert.match(terminalOutput, /40 100/u, "the remote PTY received the requested dimensions");
    } finally {
      terminalSubscription.dispose();
      await terminalService.dispose({ id: shell.id }).catch(() => undefined);
    }

    // An agent task in the remote workspace: the remote Host starts the agent, which asks the model.
    const agent = services.orvletAgentService;
    const hello = await agent.helloConversationV4();
    await agent.initializeConversationV4({
      kind: "clientHello",
      protocolVersion: (hello as { protocolVersion: number }).protocolVersion,
      clientId: "ssh-test-client",
      clientKind: "desktop",
      appVersion: RELEASE_VERSION,
      capabilities: { workspaceHookReviewUi: true },
    } as never);
    // The desktop Host answers the remote agent's runtime-preference requests from its settings
    // (remoteWorkspaceServiceCollection); these are the defaults of a fresh profile.
    const preferenceRequests: string[] = [];
    const preferencesSubscription = agent.onDynamicSessionRuntimePreferencesRequest()((request) => {
      preferenceRequests.push(request.scope ?? "");
      void agent.respondSessionRuntimePreferences({
        requestId: request.requestId,
        resolution: {
          status: "resolved",
          preferences: { askUserQuestionAutoResolutionEnabled: false, nativeSearchEnhancementsEnabled: true, memoryEnabled: false },
        },
      } as never);
    });
    const command = (type: string, sessionId: string | null, payload: Record<string, unknown>) =>
      agent.sendConversationCommandV4({
        workspacePath: workspace,
        envelope: { commandId: randomUUID(), clientId: "ssh-test-client", sessionId, type, payload, issuedAt: Date.now() } as never,
      });
    const created = await command("createSession", null, { workspaceId: workspace, config: { mode: "build" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    const sent = await command("sendText", sessionId, { text: "Hello from the SSH test" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    let rows: Array<{ kind: string; text?: string }> = [];
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const page = await agent.conversationRowsRangeV4({ workspacePath: workspace, sessionId, limit: 50 } as never);
      rows = page.rows as typeof rows;
      if (rows.some((row) => row.kind === "assistantText" && row.text === "Answer from the remote agent.")) break;
      await new Promise((done) => setTimeout(done, 200));
    }
    assert.ok(rows.some((row) => row.kind === "userInput" && row.text === "Hello from the SSH test"), JSON.stringify(rows));
    assert.ok(rows.some((row) => row.kind === "assistantText" && row.text === "Answer from the remote agent."), JSON.stringify(rows));
    assert.ok(model.prompts.some((prompt) => prompt.includes("Hello from the SSH test")), "the remote agent asked the model");
    assert.ok(preferenceRequests.length > 0, "the remote agent asked the desktop for its runtime preferences");

    // Tools run on the remote host: a Full access session runs Bash and Write in the remote workspace.
    const toolSession = await command("createSession", null, { workspaceId: workspace, config: { mode: "yolo" } });
    const toolSessionId = (toolSession.result as { sessionId: string }).sessionId;
    assert.equal((await command("sendText", toolSessionId, { text: "Record the host [[RUN-TOOLS]]" })).status, "accepted");
    for (let attempt = 0; attempt < 150 && !existsSync(join(workspace, "remote-note.txt")); attempt += 1) {
      await new Promise((done) => setTimeout(done, 200));
    }
    assert.equal(await readFile(join(workspace, "remote-note.txt"), "utf8"), "written by the remote agent\n");
    assert.equal((await readFile(join(workspace, "uname.txt"), "utf8")).trim(), "Darwin");
    assert.equal(await realpath((await readFile(join(workspace, "where.txt"), "utf8")).trim()), await realpath(workspace), "the command ran in the remote workspace");
    preferencesSubscription.dispose();
  } finally {
    await connection?.disposeAndWait({ timeoutMs: 10_000 }).catch(() => undefined);
    if (savedAgent !== undefined) process.env.SSH_AUTH_SOCK = savedAgent;
    await model.close();
    await sshd.stop();
  }
});
