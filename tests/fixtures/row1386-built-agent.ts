// Row 1386 acceptance support: the built agent as the desktop Local Host starts it
// (`orvlet.cjs app-server --stdio --surface desktop`), driven by the v4 test Host over its real
// stdio, plus the actual UI sections rendered from captured protocol responses.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { sessionDebugSnapshotSchema } from "../../packages/shared/src/session-debug.ts";
import { v4ConversationUsageResultSchema } from "../../packages/shared/src/orvlet-protocol-v4/transport.ts";
import { FakeHost } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");
export const CLI = join(REPO_ROOT, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const TSX = join(REPO_ROOT, "node_modules/.bin/tsx");
const run = promisify(execFile);

/** Isolated agent environment: no Keychain, no desktop bridge, no local runtime detection. */
export function agentEnv(home: { home: string; env: NodeJS.ProcessEnv }): NodeJS.ProcessEnv {
  return { ...home.env, ORVLET_ENV: "test", ORVLET_TEST_KEYCHAIN_DIR: join(home.home, "test-keychain"),
    ORVLET_MCP_BRIDGE_FILE: join(home.home, "no-bridge", "bridge.json"), ORVLET_LOCAL_RUNTIME_DETECTION: "off",
    LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", NO_COLOR: "1" };
}

export function startAgent(env: NodeJS.ProcessEnv, cwd: string) {
  const host = new FakeHost();
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [CLI, "app-server", "--stdio", "--surface", "desktop"],
    { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (bytes: Buffer) => { stderr = `${stderr}${bytes.toString("utf8")}`.slice(-65_536); });
  host.input.pipe(child.stdin);
  child.stdout.pipe(host.output);
  const exited = once(child, "exit");
  return {
    host,
    pid: child.pid,
    stderr: () => stderr,
    async debug(sessionId: string) {
      const response = await host.call("session/debug", { sessionId });
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return sessionDebugSnapshotSchema.parse(response.result);
    },
    async usage(sessionId: string) {
      const response = await host.call("v4/conversation/usage", { sessionId });
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return v4ConversationUsageResultSchema.parse(response.result);
    },
    async close() {
      host.input.unpipe(child.stdin);
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      const [code, signal] = await exited;
      clearTimeout(timer);
      return { code, signal };
    },
  };
}

export type BuiltAgent = ReturnType<typeof startAgent>;

/** Sends one prompt through the real v4 command path and waits until that turn's answer is idle. */
export async function runTurn(agent: BuiltAgent, sessionId: string, text: string, answer: string, requestCount: () => number) {
  const before = requestCount();
  const ack = await agent.host.command("sendText", sessionId, { text });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  await agent.host.waitFor(() => requestCount() > before &&
    agent.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === answer) &&
    agent.host.control(sessionId)?.canStop === false, 60_000, `turn "${text}"`);
}

/** Renders the actual `/cost` cache-miss section and Developer tools timeline from captured responses. */
export async function renderCacheMissUi(capturePath: string, capture: { usage: unknown; debug: unknown }, home: string) {
  await writeFile(capturePath, JSON.stringify(capture));
  const { stdout } = await run(TSX, ["--tsconfig", join(REPO_ROOT, "packages/ui/tsconfig.json"),
    join(REPO_ROOT, "packages/ui/test/fixtures/renderPromptCacheMissRow1386.tsx"), capturePath],
  { cwd: REPO_ROOT, env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR } });
  return JSON.parse(stdout) as { cost: string; timeline: string };
}

export const renderedCauseLabels = (markup: string) => [...markup.matchAll(/Likely cause: ([^.<]+)\./gu)].map((match) => match[1]);

export interface CacheStep { promptTokens: number; cachedTokens: number; text: string }
interface TurnRequest { model: string; systemDigest: string; toolsDigest: string; toolNames: string[]; lastUser: string }

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** Scripted OpenAI-compatible model on 127.0.0.1 reporting `prompt_tokens_details.cached_tokens` per agent turn. */
export async function startCacheModel() {
  const script: CacheStep[] = [];
  const requests: TurnRequest[] = [];
  const unscripted: string[] = [];
  const base = { id: "row1386", created: 1, object: "chat.completion.chunk" };
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });
  async function handle(request: IncomingMessage, response: ServerResponse) {
    assert.equal(request.socket.remoteAddress, "127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const messages: Array<{ role: string; content: unknown }> = body.messages ?? [];
    const last = messages.at(-1);
    const lastText = JSON.stringify(last?.content ?? "");
    const tools: Array<{ function?: { name?: string } }> = Array.isArray(body.tools) ? body.tools : [];
    const isTurn = Boolean(body.stream) && tools.length > 0 && !lastText.includes("memory extraction subagent");
    if (!isTurn) {
      // Titles and other side requests never consume the script and report no cache usage.
      const text = body.stream ? "Nothing to save." : "Fixture title";
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, model: body.model, object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ ...base, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    const scripted = script.shift();
    // An unscripted agent request is answered without cache usage and counted, so a caller can
    // refuse a run whose request sequence differs from the script.
    if (!scripted) unscripted.push(lastText.slice(0, 200));
    const step = scripted ?? { promptTokens: 10, cachedTokens: 0, text: "Done." };
    if (scripted) requests.push({
      model: String(body.model),
      systemDigest: digest(messages.filter((message) => message.role === "system" || message.role === "developer")),
      toolsDigest: digest(body.tools),
      toolNames: tools.map((tool) => tool.function?.name ?? "").sort(),
      lastUser: typeof last?.content === "string" ? last.content.slice(0, 200) : lastText.slice(0, 200),
    });
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (value: Record<string, unknown>) => response.write(`data: ${JSON.stringify({ ...base, model: body.model, ...value })}\n\n`);
    send({ choices: [{ index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    send({ choices: [], usage: { prompt_tokens: step.promptTokens, completion_tokens: 5,
      total_tokens: step.promptTokens + 5, prompt_tokens_details: { cached_tokens: step.cachedTokens } } });
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { port: address.port, script, requests, unscripted, close: async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  } };
}
