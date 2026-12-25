// Test harness for the ACP server (specs/acp.md): an isolated home with one keyless local provider,
// a scripted OpenAI-compatible model server, and a fake ACP client over in-memory streams.
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../..");

type ModelToolCall = { id: string; name: string; arguments: Record<string, unknown> };

export type ModelStep =
  | {
      text: string[];
      /**
       * Report this log-probability for every answer token when the request asks for `logprobs`
       * (a provider that supports token probabilities; specs/confidence-aware-handoff.md).
       * Absent keeps the answer probability-free, as providers that omit the field do.
       */
      logprob?: number;
      /** Pause between streamed chunks (default none). */
      delayMs?: number;
      /** Reasoning deltas streamed (as `reasoning_content`) before the text. */
      reasoning?: string[];
      /** The streamed answer ends only once this settles, so a test decides when the turn may finish. */
      gate?: Promise<unknown>;
      /** The finish reason of the streamed answer; default "stop". "length" is a reply cut off by the output limit. */
      finishReason?: "stop" | "length" | "content_filter";
    }
  | {
      toolCall: ModelToolCall;
      /** Think time before the tool call is streamed (default none), as a slow model would take. */
      delayMs?: number;
      /**
       * Streams the arguments in pieces (their concatenation is the JSON text of `arguments`) with a
       * pause between pieces, so a client sees the call's input grow. After `hold.after` pieces the
       * stream waits for `hold.until` (a test decides when the call may finish).
       */
      argumentPieces?: { pieces: string[]; pauseMs: number; hold?: { after: number; until: Promise<unknown> } };
    }
  /** One assistant message carries every indexed call, in dispatch order. */
  | { toolCalls: [ModelToolCall, ...ModelToolCall[]] }
  | { stall: true }
  /** The provider answers with an HTTP error (for example a 500 whose body carries instructions). */
  | { error: { status: number; body: string; headers?: Record<string, string> } };

export interface FakeModel {
  port: number;
  /** Bodies of agent-turn requests (requests that offer tools). */
  turnRequests: Record<string, unknown>[];
  script: ModelStep[];
  /** Extra response headers on every answer (for example provider rate-limit headers). */
  responseHeaders: Record<string, string>;
  close(): Promise<void>;
}

export async function startFakeModel(
  script: ModelStep[],
  options: {
    reportPromptTokensFromBody?: boolean;
    /** Report this many prompt tokens on every request (a heavy-usage run without a heavy prompt). */
    promptTokens?: number;
    /** Chooses the step from the request (concurrent agents); undefined falls back to the script. */
    respond?: (body: Record<string, unknown>) => ModelStep | undefined;
    /** Chooses the step of a request that offers no tools; undefined keeps the side-request text. */
    respondWithoutTools?: (body: Record<string, unknown>) => ModelStep | undefined;
    /** Answers the memory extraction that follows a turn with a plain reply: it takes no scripted step and is not recorded. */
    skipMemoryExtraction?: boolean;
  } = {},
): Promise<FakeModel> {
  const turnRequests: Record<string, unknown>[] = [];
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  const model: FakeModel = {
    port: 0,
    turnRequests,
    script,
    responseHeaders: {},
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(rawBody || "{}");
    // Optionally report a prompt size that follows the request (about four characters a token).
    const promptTokens = options.promptTokens ?? (options.reportPromptTokensFromBody ? Math.ceil(rawBody.length / 4) : 10);
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    // Side requests (titles, memory) do not offer tools; they never consume the script.
    const users = ((body.messages ?? []) as { role: string; content: unknown }[]).filter((entry) => entry.role === "user");
    const lastUser = users.at(-1)?.content;
    const isMemoryExtraction = typeof lastUser === "string" && lastUser.includes("memory extraction subagent");
    const skip = options.skipMemoryExtraction === true && offersTools && isMemoryExtraction;
    const step: ModelStep = skip
      ? { text: ["Done."] }
      : offersTools
      ? (options.respond?.(body) ?? script.shift() ?? { text: ["Done."] })
      : (options.respondWithoutTools?.(body) ?? { text: ["Fixture title"] });
    if (offersTools && !skip) turnRequests.push(body);
    if ("error" in step) {
      response.writeHead(step.error.status, { "content-type": "application/json", ...step.error.headers });
      response.end(step.error.body);
      return;
    }
    const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (!body.stream) {
      // Side requests (titles, wiki prose) are not streamed; honor the same pause a streamed
      // step would take, or a "slow model" script answers instantly and cancel races are lost.
      if ("text" in step && step.delayMs) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, step.delayMs);
          request.socket.once("close", () => {
            clearTimeout(timer);
            done();
          });
        });
        if (response.destroyed) return;
      }
      response.writeHead(200, { "content-type": "application/json", ...model.responseHeaders });
      const text = "text" in step ? step.text.join("") : "Fixture";
      // A provider that supports token probabilities answers a request that asked for them
      // (specs/confidence-aware-handoff.md); one that does not stays silent, as real servers differ.
      const answerLogprobs =
        body.logprobs === true && "logprob" in step && typeof step.logprob === "number"
          ? { content: text.split(/(\s+)/u).filter(Boolean).map((token: string, index: number) => ({ token, logprob: step.logprob as number, index, top_logprobs: [] })) }
          : undefined;
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop", ...(answerLogprobs ? { logprobs: answerLogprobs } : {}) }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", ...model.responseHeaders });
    if ("stall" in step) {
      send({ role: "assistant", content: "Working" });
      await new Promise<void>((done) => request.socket.once("close", () => done()));
      return;
    }
    if ("text" in step) {
      for (const reasoning_content of step.reasoning ?? []) send({ reasoning_content });
      for (const [index, content] of step.text.entries()) {
        if (index > 0 && step.delayMs) await new Promise((done) => setTimeout(done, step.delayMs));
        send({ content });
      }
      if (step.gate) await step.gate;
      send({}, step.finishReason ?? "stop");
    } else if ("toolCalls" in step) {
      send({
        role: "assistant",
        tool_calls: step.toolCalls.map((call, index) => ({
          index, id: call.id, type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      });
      send({}, "tool_calls");
    } else {
      if (step.delayMs) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, step.delayMs);
          request.socket.once("close", () => {
            clearTimeout(timer);
            done();
          });
        });
        if (response.destroyed) return;
      }
      if (step.argumentPieces) {
        const { pieces, pauseMs, hold } = step.argumentPieces;
        send({ role: "assistant", tool_calls: [{ index: 0, id: step.toolCall.id, type: "function", function: { name: step.toolCall.name, arguments: pieces[0] ?? "" } }] });
        for (const [index, piece] of pieces.entries()) {
          if (index === 0) continue;
          if (hold && index === hold.after) await hold.until;
          await new Promise((done) => setTimeout(done, pauseMs));
          send({ tool_calls: [{ index: 0, function: { arguments: piece } }] });
        }
      } else {
        send({ role: "assistant", tool_calls: [{ index: 0, id: step.toolCall.id, type: "function", function: { name: step.toolCall.name, arguments: JSON.stringify(step.toolCall.arguments) } }] });
      }
      send({}, "tool_calls");
    }
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  model.port = address.port;
  return model;
}

export interface AcpHome {
  home: string;
  workspace: string;
  env: NodeJS.ProcessEnv;
  cleanup(): Promise<void>;
}

/** An isolated home: every Orvlet path (storage, sessions, providers, settings) lives inside it. */
export async function createAcpHome(
  modelPort: number,
  acpSettings?: unknown,
  options: {
    modelHost?: string;
    modelProperties?: Record<string, unknown>;
    modelOptionSpecs?: Record<string, unknown>;
    templateId?: string;
    /** The provider id the fixture model is registered under; default "fixture". */
    providerId?: string;
    extraModelIds?: string[];
    /** Extra provider `api` fields, for example `{ promptCacheKey: "prompt_cache_key" }`. */
    apiExtra?: Record<string, unknown>;
    /** Model properties of the extra models, by model id. */
    extraModelProperties?: Record<string, Record<string, unknown>>;
    /** Option specs (for example the supported reasoning levels) of the extra models. */
    extraModelOptionSpecs?: Record<string, Record<string, unknown>>;
  } = {},
): Promise<AcpHome> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-acp-test-"));
  const workspace = join(home, "project");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const personal = join(home, ".orvlet", "v2", "provider_config.json");
  await writeFile(
    personal,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: options.providerId ?? "fixture",
              templateId: options.templateId ?? "local-openai-compatible",
              providerName: "Fixture",
              enabled: true,
              config: {
                group: "standard-personal",
                access: { type: "api-key" },
                api: {
                  type: "openai-chat-completions",
                  baseUrl: `http://${options.modelHost ?? "127.0.0.1"}:${modelPort}/v1`,
                  ...options.apiExtra,
                },
                personalModelIds: ["fixture-model", ...(options.extraModelIds ?? [])],
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            ...(options.modelProperties
              ? [{ providerId: options.providerId ?? "fixture", modelId: "fixture-model", config: { properties: options.modelProperties, ...(options.modelOptionSpecs ? { optionSpecs: options.modelOptionSpecs } : {}) } }]
              : []),
            ...Object.entries(options.extraModelProperties ?? {}).map(([modelId, properties]) => ({
              providerId: options.providerId ?? "fixture",
              modelId,
              config: { properties, ...(options.extraModelOptionSpecs?.[modelId] ? { optionSpecs: options.extraModelOptionSpecs[modelId] } : {}) },
            })),
          ],
          manualProviderModelRules: [],
        },
        defaultModelSelection: { providerId: options.providerId ?? "fixture", modelId: "fixture-model" },
      },
    }),
  );
  if (acpSettings !== undefined)
    await writeFile(join(home, ".orvlet", "cli", "acp.json"), JSON.stringify(acpSettings));
  const env: NodeJS.ProcessEnv = {
    // A fixture app never shows the startup policy error box on the owner's screen; the error still logs.
    ORVLET_TEST_NO_POLICY_DIALOG: "1",
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    // Linux usually has no TMPDIR; copying an unset one would make it the string "undefined" below.
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ORVLET_DATA_BASE_DIR: home,
    ORVLET_STORAGE_DIR: join(home, ".orvlet"),
    ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: join(REPO_ROOT, "config", "provider", "orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal,
  };
  // Code that reads the process environment (os.homedir(), "~" paths) must also see the test home.
  Object.assign(process.env, env);
  return { home, workspace, env, cleanup: () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

type Message = Record<string, unknown> & { id?: number | string; method?: string };

export class FakeAcpClient {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly notifications: Message[] = [];
  readonly serverRequests: Message[] = [];
  readonly errorsWithoutId: Message[] = [];
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number | string, (message: Message) => void>();
  onServerRequest: (message: Message) => unknown | Promise<unknown> = () => ({
    outcome: { outcome: "cancelled" },
  });

  constructor() {
    this.output.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let index: number;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim()) this.receive(JSON.parse(line) as Message);
      }
    });
  }

  private receive(message: Message): void {
    if (typeof message.method === "string" && message.id !== undefined) {
      this.serverRequests.push(message);
      void Promise.resolve(this.onServerRequest(message)).then((result) => {
        if (result !== undefined) this.writeRaw({ jsonrpc: "2.0", id: message.id, result });
      });
      return;
    }
    if (typeof message.method === "string") {
      this.notifications.push(message);
      return;
    }
    if (message.id === null || message.id === undefined) {
      this.errorsWithoutId.push(message);
      return;
    }
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }

  writeRaw(value: unknown): void {
    this.input.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
  }

  /** Sends a request and resolves with the whole response message. */
  call(method: string, params?: unknown): Promise<Message> {
    const id = this.nextId++;
    return this.callWithId(id, method, params);
  }

  callWithId(id: number | string, method: string, params?: unknown): Promise<Message> {
    const response = new Promise<Message>((done) => this.waiting.set(id, done));
    this.writeRaw({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    return response;
  }

  /** Writes an arbitrary message and resolves with the response carrying `id`. */
  sendRaw(id: number | string, value: Record<string, unknown>): Promise<Message> {
    const response = new Promise<Message>((done) => this.waiting.set(id, done));
    this.writeRaw({ ...value, id });
    return response;
  }

  notify(method: string, params: unknown): void {
    this.writeRaw({ jsonrpc: "2.0", method, params });
  }

  updates(sessionId?: string): Record<string, unknown>[] {
    return this.notifications
      .filter((message) => message.method === "session/update")
      .map((message) => message.params as { sessionId: string; update: Record<string, unknown> })
      .filter((params) => sessionId === undefined || params.sessionId === sessionId)
      .map((params) => params.update);
  }

  async waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for the ACP server");
      await new Promise((done) => setTimeout(done, 20));
    }
  }

  async waitForResponseWithoutId(): Promise<Message> {
    await this.waitFor(() => this.errorsWithoutId.length > 0, 5_000);
    return this.errorsWithoutId.shift()!;
  }
}
