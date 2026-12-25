// Test harness for the headless CLI (specs/headless-cli.md): an isolated home with one keyless
// local provider, a scripted OpenAI-compatible model on 127.0.0.1, and a runner that spawns the
// built `orvlet` bundle with that home. Nothing reaches the network or the user's own home.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../..");
export const CLI_BUNDLE = join(REPO_ROOT, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");

const HARNESS_COMPILE_CACHE_DIR = join(tmpdir(), `orvlet-cli-test-compile-cache-${process.pid}`);
process.once("exit", () => {
  try {
    rmSync(HARNESS_COMPILE_CACHE_DIR, { recursive: true, force: true });
  } catch {}
});

export type ModelStep =
  | { text: string; /** A provider-typed finish reason (for example `tool_call_in_reasoning`) and reasoning text, for engine-shaped turns. */ finishReason?: string; reasoning?: string }
  /** A string `arguments` is sent as written, so a test can stream damaged or truncated JSON. */
  | { toolCall: { name: string; arguments: Record<string, unknown> | string } };

export interface FakeModel {
  port: number;
  /** Bodies of agent requests (requests that offer tools). */
  turnRequests: Record<string, unknown>[];
  /** Bodies of every chat/completions request, including tool-less model calls. */
  requests: Record<string, unknown>[];
  script: ModelStep[];
  close(): Promise<void>;
}

/**
 * Decides each agent-turn answer (requests that offer tools) from the request body. It may wait,
 * which keeps that agent's model request open (used to hold a background agent running).
 */
export type ModelResponder = (body: Record<string, unknown>, index: number) => ModelStep | Promise<ModelStep>;

export async function startFakeModel(
  script: ModelStep[] | ModelResponder,
  options?: {
    respondToAll?: boolean;
    /** The usage block of every streamed answer (OpenAI shape), for example with `completion_tokens_details`. */
    usage?: Record<string, unknown>;
  },
): Promise<FakeModel> {
  const steps: ModelStep[] = Array.isArray(script) ? script : [];
  const responder: ModelResponder = Array.isArray(script)
    ? () => steps.shift() ?? { text: "Done." }
    : script;
  const respondToAll = options?.respondToAll === true;
  const turnRequests: Record<string, unknown>[] = [];
  const requests: Record<string, unknown>[] = [];
  let callId = 0;
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    if (!String(request.url).includes("/chat/completions")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    requests.push(body);
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    // Side requests (titles, memory) offer no tools and never consume the script.
    let step: ModelStep = { text: "Fixture title" };
    if (offersTools) {
      turnRequests.push(body);
      step = await responder(body, turnRequests.length - 1);
    } else if (respondToAll) {
      step = await responder(body, requests.length - 1);
    }
    const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      const text = "text" in step ? step.text : "";
      response.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if ("text" in step) {
      if (step.reasoning) send({ role: "assistant", reasoning_content: step.reasoning });
      send({ role: "assistant", content: step.text });
      send({}, step.finishReason ?? "stop");
    } else {
      callId += 1;
      send({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call_${callId}`,
            type: "function",
            function: { name: step.toolCall.name, arguments: typeof step.toolCall.arguments === "string" ? step.toolCall.arguments : JSON.stringify(step.toolCall.arguments) },
          },
        ],
      });
      send({}, "tool_calls");
    }
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [], usage: options?.usage ?? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The fake model has no port.");
  return {
    port: address.port,
    turnRequests,
    requests,
    script: steps,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

export interface IsolatedHome {
  home: string;
  workspace: string;
  env: NodeJS.ProcessEnv;
  cleanup(): Promise<void>;
}

/**
 * Every Orvlet path (storage, sessions, providers, settings) lives inside a temporary home.
 * `modelProperties` sets the fixture model's stored properties (for example `promptProfile: "full"`).
 * `endpoint` points the provider at a real OpenAI-compatible base URL and model id instead of the
 * fake model on `modelPort` (used by the row 2002 real-engine footprint runs).
 */
export async function createIsolatedHome(
  modelPort?: number,
  modelProperties?: Record<string, unknown>,
  endpoint?: { baseUrl: string; modelId: string },
): Promise<IsolatedHome> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-cli-test-"));
  const workspace = join(home, "project");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const personal = join(home, ".orvlet", "v2", "provider_config.json");
  const modelId = endpoint?.modelId ?? "fixture-model";
  if (modelPort !== undefined || endpoint !== undefined) {
    await writeFile(
      personal,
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
                  api: { type: "openai-chat-completions", baseUrl: endpoint?.baseUrl ?? `http://127.0.0.1:${modelPort}/v1` },
                  personalModelIds: [modelId],
                },
              },
            ],
          },
          modelConfigRules: {
            providerModelRules: modelProperties
              ? [{ providerId: "fixture", modelId, config: { properties: modelProperties } }]
              : [],
            manualProviderModelRules: [],
          },
          defaultModelSelection: { providerId: "fixture", modelId },
        },
      }),
    );
  }
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: process.env.TMPDIR,
    ORVLET_DATA_BASE_DIR: home,
    ORVLET_STORAGE_DIR: join(home, ".orvlet"),
    ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: join(REPO_ROOT, "config", "provider", "orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal,
    // Never pick up the user's desktop bridge.
    ORVLET_MCP_BRIDGE_FILE: join(home, "no-bridge", "bridge.json"),
    // Never reach the real Keychain: a folder stands in for it (specs/mcp-oauth-storage.md).
    ORVLET_ENV: "test",
    ORVLET_TEST_KEYCHAIN_DIR: join(home, "test-keychain"),
    NO_COLOR: "1",
  };
  return { home, workspace, env, cleanup: () => rm(home, { recursive: true, force: true }) };
}

export interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Spawns the built CLI with the isolated environment; `stdin` is written and closed. */
export async function runCli(
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string; stdin?: string; timeoutMs?: number },
): Promise<CliRun> {
  const env =
    options.env.NODE_COMPILE_CACHE === undefined && options.env.NODE_DISABLE_COMPILE_CACHE === undefined
      ? { ...options.env, NODE_COMPILE_CACHE: HARNESS_COMPILE_CACHE_DIR }
      : options.env;
  const child = spawn(process.execPath, [CLI_BUNDLE, ...args], {
    cwd: options.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  child.stdin.end(options.stdin ?? "");
  const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 60_000);
  const [code] = (await once(child, "exit")) as [number | null];
  clearTimeout(timer);
  return { code, stdout, stderr };
}
