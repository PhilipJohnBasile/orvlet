// Live Orvlet Engine harness for real-model tests: a disposable home whose Hugging Face cache links,
// read-only, to models already on this Mac; the release engine started with Main's own process
// starter; named API keys created with Main's own key store. Nothing is downloaded.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createOrvletEngineApiKeys } from "../../packages/desktop/src/main/orvletEngineApiKeys.ts";
import { startOrvletEngineProcess, type OrvletEngineProcess } from "../../packages/desktop/src/main/orvletEngineProcess.ts";
import type { OrvletEngineOptions } from "../../packages/shared/src/orvlet-engine.ts";
import { freshEngineBinary } from "./engineBinary.ts";

export const QWEN3_MLX = "mlx-community/Qwen3-0.6B-4bit";
export const BGE_GGUF = "unsloth/bge-small-en-v1.5-GGUF";

const sourceHub = process.env.ORVLET_LIVE_HF_HUB ?? join(homedir(), ".cache", "huggingface", "hub");

/** The release engine built from this checkout, when it is newer than every engine source file. */
export async function liveEngineBinary(): Promise<string | null> {
  const binary = process.env.ORVLET_ENGINE_TEST_BINARY ??
    join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/out/Products/Release/orvlet-engine");
  return freshEngineBinary(binary);
}

export function modelOnDisk(repository: string): boolean {
  return existsSync(join(sourceHub, `models--${repository.replace("/", "--")}`, "snapshots"));
}

/** A short-path disposable home whose HF cache links to the named repositories on this Mac. */
export async function liveModelHome(repositories: readonly string[]): Promise<{ home: string; dispose(): Promise<void> }> {
  const home = await mkdtemp("/tmp/orvlet-live-home-");
  const hub = join(home, ".cache", "huggingface", "hub");
  await mkdir(hub, { recursive: true });
  for (const repository of repositories) {
    const name = `models--${repository.replace("/", "--")}`;
    await symlink(join(sourceHub, name), join(hub, name));
  }
  return { home, dispose: () => rm(home, { recursive: true, force: true }) };
}

export interface LiveEngine {
  readonly process: OrvletEngineProcess;
  readonly token: string;
  readonly baseUrl: string;
  stop(): Promise<void>;
}

export async function startLiveEngine(binary: string, home: string, extra: Partial<OrvletEngineOptions> = {}): Promise<LiveEngine> {
  const token = randomBytes(32).toString("hex");
  const process = await startOrvletEngineProcess({
    executablePath: binary,
    token,
    engineOptions: {
      idleUnloadSeconds: 0,
      promptReuse: false,
      home,
      modelsDirectory: join(home, "models"),
      stateDirectory: join(home, "state"),
      ...extra,
    },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  return { process, token, baseUrl: `http://127.0.0.1:${process.port}/v1`, stop: () => process.stop() };
}

/** Lists the engine's models through the control channel, as Main does. */
export async function engineModels(engine: LiveEngine): Promise<{ id: string; kind?: string; format?: string }[]> {
  const result = (await engine.process.request("listModels", { refresh: true }, { timeoutMs: 60_000 })) as
    | { models?: { id: string; kind?: string; format?: string }[] }
    | { id: string; kind?: string; format?: string }[];
  return Array.isArray(result) ? result : result.models ?? [];
}

/** Loads a model through the control channel, as Settings → Local models → Load does. */
export async function loadModel(engine: LiveEngine, model: string): Promise<void> {
  await engine.process.request("load", { model }, { timeoutMs: 300_000 });
}

/** Main's own named-key store for this engine; keys reach the engine as Main sends them. */
export function namedKeyStore(engine: LiveEngine, home: string) {
  const keys = createOrvletEngineApiKeys({
    engine: { apiKeys: (method, params) => engine.process.request(method, params, { timeoutMs: 10_000 }) },
    filePath: join(home, "engine-api-keys.json"),
    logger: { info() {}, warn() {} },
  });
  return {
    async create(name: string, scopes: ("inference" | "models:read")[]) {
      const created = await keys.create({ name, scopes });
      const view = await keys.view();
      const port = view.gateway?.port;
      if (!port) throw new Error("The engine reported no API-key gateway.");
      const id = view.keys.find((entry) => entry.name === name)?.id;
      return { key: created.key, endpoint: `http://127.0.0.1:${port}/v1`, port, revoke: () => keys.revoke(id!) };
    },
  };
}

/** One named key; the gateway stays up while any key exists. */
export async function createNamedKey(engine: LiveEngine, home: string, scopes: ("inference" | "models:read")[]) {
  return namedKeyStore(engine, home).create("Live test", scopes);
}
