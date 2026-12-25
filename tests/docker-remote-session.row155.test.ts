// Run with:
// ORVLET_TEST_DOCKER=1 ORVLET_TEST_DOCKER_IMAGE=<local glibc image> ORVLET_TEST_DOCKER_HOST_IP=<host address seen from containers> \
//   pnpm exec tsx --test tests/docker-remote-session.row155.test.ts
// Docker remote workspaces against a real Docker daemon (row 155). The test creates one disposable
// container from an image already present (--pull=never) and connects with the desktop's own remote
// path (createRemoteBackend kind=docker + connectRemote): detect the container, deploy this branch's
// remote asset release (packages/desktop/remote-assets, built with `pnpm prepare:remote-assets`),
// start the remote server and use its services: files, a terminal command and an agent task whose
// tools run inside the container. The model is a scripted server on this Mac's 127.0.0.1, reached
// from the container at ORVLET_TEST_DOCKER_HOST_IP. It then disconnects, checks the remote server
// stopped, reconnects (the deployment is reused) and finds the earlier task again. The container is
// removed at the end. The image must use glibc: the remote release ships glibc builds of Node.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { resolveDockerCommand } from "../packages/server/src/remote/docker-detect.ts";
import type { RemoteConnection } from "../packages/server/src/remote/connect.ts";

const RELEASE_VERSION = (
  await import("../scripts/release-version.mjs")
).resolveReleaseIdentity(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).appVersion as string;
(globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = RELEASE_VERSION;
const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
const { connectRemote } = await import("../packages/server/src/remote/connect.ts");
const exec = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const RELEASE_DIR = join(REPO_ROOT, "packages", "desktop", "remote-assets", "releases", RELEASE_VERSION);
const IMAGE = process.env.ORVLET_TEST_DOCKER_IMAGE?.trim() ?? "";
const HOST_IP = process.env.ORVLET_TEST_DOCKER_HOST_IP?.trim() ?? "";
const enabled = process.env.ORVLET_TEST_DOCKER === "1";

async function docker(args: string[], input?: string): Promise<string> {
  if (input === undefined) {
    const { stdout } = await exec(resolveDockerCommand(), args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  }
  const child = spawn(resolveDockerCommand(), args, { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  child.stdin.end(input);
  const [code] = (await once(child, "close")) as [number];
  assert.equal(code, 0, `docker ${args.join(" ")} failed: ${stderr}`);
  return stdout;
}

/** A scripted OpenAI-compatible model on 127.0.0.1; the container reaches it through HOST_IP. */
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
      const text = offersTools ? "Answer from the container agent." : "Container title";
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
        const call =
          toolCalls === 0
            ? { name: "Bash", arguments: { command: "uname -s > uname.txt && pwd > where.txt && cat /etc/hostname > host.txt", description: "Record the host" } }
            : { name: "Write", arguments: { file_path: "container-note.txt", content: "written by the container agent\n" } };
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

async function remoteServerRunning(container: string): Promise<boolean> {
  const out = await docker(["exec", container, "sh", "-c", "for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < \"$f\" 2>/dev/null; echo; done"]);
  return out.split("\n").some((line) => line.includes("orvlet-server"));
}

async function waitFor(check: () => Promise<boolean>, label: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 200));
  }
  assert.fail(`Timed out: ${label}`);
}

function agentHelpers(connection: RemoteConnection, workspace: string, clientId: string) {
  const agent = connection.services.orvletAgentService;
  const command = (type: string, sessionId: string | null, payload: Record<string, unknown>) =>
    agent.sendConversationCommandV4({
      workspacePath: workspace,
      envelope: { commandId: randomUUID(), clientId, sessionId, type, payload, issuedAt: Date.now() } as never,
    });
  const rows = async (sessionId: string) =>
    ((await agent.conversationRowsRangeV4({ workspacePath: workspace, sessionId, limit: 50 } as never)).rows as Array<{ kind: string; text?: string }>);
  const start = async () => {
    const hello = await agent.helloConversationV4();
    await agent.initializeConversationV4({
      kind: "clientHello",
      protocolVersion: (hello as { protocolVersion: number }).protocolVersion,
      clientId,
      clientKind: "desktop",
      appVersion: RELEASE_VERSION,
      capabilities: { workspaceHookReviewUi: true },
    } as never);
    // Answer runtime-preference requests the way the desktop Host does for a fresh profile.
    return agent.onDynamicSessionRuntimePreferencesRequest()((request) => {
      void agent.respondSessionRuntimePreferences({
        requestId: request.requestId,
        resolution: {
          status: "resolved",
          preferences: { askUserQuestionAutoResolutionEnabled: false, nativeSearchEnhancementsEnabled: true, memoryEnabled: false },
        },
      } as never);
    });
  };
  return { command, rows, start };
}

test("connect to a real Docker container, use files, terminal and an agent task, disconnect and reconnect", { skip: !enabled, timeout: 600_000 }, async () => {
  assert.ok(IMAGE, "Set ORVLET_TEST_DOCKER_IMAGE to an image already present on this machine");
  assert.ok(HOST_IP, "Set ORVLET_TEST_DOCKER_HOST_IP to this Mac's address as seen from containers");
  assert.ok(existsSync(RELEASE_DIR), `Build the local remote asset release first: ${RELEASE_DIR}`);
  const container = `orvlet-row155-${randomUUID().slice(0, 8)}`;
  const model = await startModel();
  let connection: RemoteConnection | undefined;
  try {
    await docker(["run", "-d", "--pull=never", "--name", container, IMAGE, "sleep", "infinity"]);
    const workspace = "/root/project";
    await docker(["exec", container, "sh", "-c", `mkdir -p ${workspace} /root/.orvlet/v2 && printf '# Container project\\n' > ${workspace}/README.md`]);
    // The container user's provider configuration: the scripted model on this Mac.
    await docker(
      ["exec", "-i", container, "sh", "-c", "cat > /root/.orvlet/v2/provider_config.json"],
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
                  api: { type: "openai-chat-completions", baseUrl: `http://${HOST_IP}:${model.port}/v1` },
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

    // 1. Connect: detect, deploy the release into the container, start the server, handshake.
    const connectStarted = Date.now();
    connection = await connectRemote(await createRemoteBackend({ kind: "docker", container }), {
      localAssetReleaseDir: RELEASE_DIR,
      clientId: "docker-test",
    });
    const firstConnectMs = Date.now() - connectStarted;
    assert.ok(await remoteServerRunning(container), "the remote server runs inside the container");
    assert.match(await docker(["exec", container, "sh", "-c", "ls /root/.orvlet"]), /server/u, "deployed under the container HOME");

    // 2. Files through the remote file service.
    const entries = await connection.services.fileService.readdir({ path: workspace });
    assert.ok(entries.some((entry: { name: string }) => entry.name === "README.md"), JSON.stringify(entries));
    assert.match(JSON.stringify(await connection.services.fileService.readTextFile({ path: `${workspace}/README.md` })), /Container project/u);

    // 3. A terminal command runs in the container.
    const terminal = connection.services.terminalService;
    const shell = await terminal.create({ cols: 80, rows: 24, cwd: workspace });
    let output = "";
    const subscription = terminal.onDynamicData(shell.id)((chunk) => {
      output += chunk;
    });
    try {
      const nonce = randomUUID().replaceAll("-", "");
      // Printed from two parts so only the shell's output (not the echo) contains the joined marker.
      await terminal.write({ id: shell.id, data: `printf '%s%s:%s\\n' ROW155_ ${nonce} "$(uname -s)"\n` });
      await waitFor(async () => output.includes(`ROW155_${nonce}:Linux`), "terminal output");
    } finally {
      subscription.dispose();
      await terminal.dispose({ id: shell.id }).catch(() => undefined);
    }

    // 4. An agent task: a chat turn, then a Full access turn whose tools run inside the container.
    const first = agentHelpers(connection, workspace, "docker-test-client");
    const preferences = await first.start();
    const created = await first.command("createSession", null, { workspaceId: workspace, config: { mode: "build" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    assert.equal((await first.command("sendText", sessionId, { text: "Hello from the Docker test" })).status, "accepted");
    await waitFor(
      async () => (await first.rows(sessionId)).some((row) => row.kind === "assistantText" && row.text === "Answer from the container agent."),
      "remote agent answer",
      60_000,
    );
    assert.ok(model.prompts.some((prompt) => prompt.includes("Hello from the Docker test")), "the container agent asked the model");
    const toolSession = await first.command("createSession", null, { workspaceId: workspace, config: { mode: "yolo" } });
    const toolSessionId = (toolSession.result as { sessionId: string }).sessionId;
    assert.equal((await first.command("sendText", toolSessionId, { text: "Record the host [[RUN-TOOLS]]" })).status, "accepted");
    await waitFor(
      async () => (await docker(["exec", container, "sh", "-c", `cat ${workspace}/container-note.txt 2>/dev/null || true`])) === "written by the container agent\n",
      "Write in the container",
      60_000,
    );
    assert.equal((await docker(["exec", container, "cat", `${workspace}/uname.txt`])).trim(), "Linux");
    assert.equal((await docker(["exec", container, "cat", `${workspace}/where.txt`])).trim(), workspace);
    assert.equal(
      (await docker(["exec", container, "cat", `${workspace}/host.txt`])).trim(),
      (await docker(["exec", container, "cat", "/etc/hostname"])).trim(),
      "the command ran in this container",
    );
    preferences.dispose();

    // 5. Disconnect: the remote server stops.
    await connection.disposeAndWait({ timeoutMs: 15_000 });
    connection = undefined;
    await waitFor(async () => !(await remoteServerRunning(container)), "remote server stopped after disconnect");

    // 6. Reconnect (a restart of the remote side): the deployment is reused and the task is still there.
    const reconnectStarted = Date.now();
    connection = await connectRemote(await createRemoteBackend({ kind: "docker", container }), {
      localAssetReleaseDir: RELEASE_DIR,
      clientId: "docker-test-2",
    });
    const reconnectMs = Date.now() - reconnectStarted;
    assert.ok(await remoteServerRunning(container));
    const second = agentHelpers(connection, workspace, "docker-test-client-2");
    const preferencesAgain = await second.start();
    const restoredRows = await second.rows(sessionId);
    assert.ok(restoredRows.some((row) => row.kind === "userInput" && row.text === "Hello from the Docker test"), JSON.stringify(restoredRows));
    assert.ok(restoredRows.some((row) => row.kind === "assistantText" && row.text === "Answer from the container agent."));
    preferencesAgain.dispose();
    console.log(JSON.stringify({ container, image: IMAGE, firstConnectMs, reconnectMs, modelPrompts: model.prompts.length }));
  } finally {
    await connection?.disposeAndWait({ timeoutMs: 10_000 }).catch(() => undefined);
    await docker(["rm", "-f", container]).catch(() => undefined);
    await model.close();
  }
});
