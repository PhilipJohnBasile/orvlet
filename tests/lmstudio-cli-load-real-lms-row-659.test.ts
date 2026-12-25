// Ledger row 659 (`lms load --gpu --parallel --ttl --context-length`): Orvlet's Main-owned LM
// Studio load path (`loadLmStudioCliModel`) driving the user's real `lms` CLI against a scripted
// LM Studio protocol server on 127.0.0.1:1234 (tests/fixtures/lmStudioProtocolServer.ts).
//
// Opt-in: set ORVLET_TEST_LMS_CLI to an installed `lms` executable, for example
//   ORVLET_TEST_LMS_CLI="$HOME/.lmstudio/bin/lms" pnpm exec tsx --test tests/lmstudio-cli-load-real-lms-row-659.test.ts
// The CLI runs with a temporary HOME, so it never reads or writes the user's LM Studio folder,
// never wakes LM Studio (no install location is recorded there) and only talks to the scripted
// server. Port 1234 must be free: the CLI path only targets LM Studio's default local server.
// This proves the argv Orvlet builds is accepted by the real CLI and reaches LM Studio's protocol
// as the intended load configuration. It does not load a real model in a real LM Studio.
import assert from "node:assert/strict";
import { execFile, type spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { loadLmStudioCliModel } from "../packages/desktop/src/main/lmStudioSpeculativeLoad.ts";
import { loadConfigField, startFakeLmStudioServer, type FakeLmStudioServer } from "./fixtures/lmStudioProtocolServer.ts";

const execFileAsync = promisify(execFile);
const LMS = process.env.ORVLET_TEST_LMS_CLI?.trim();
const BASE_URL = "http://127.0.0.1:1234/v1";

async function portIsFree(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

async function skipReason(): Promise<string | undefined> {
  if (!LMS) return "set ORVLET_TEST_LMS_CLI to an installed lms executable";
  try {
    await access(LMS, fsConstants.X_OK);
  } catch {
    return `ORVLET_TEST_LMS_CLI is not executable: ${LMS}`;
  }
  if (!(await portIsFree(1234))) return "port 1234 is in use (a real LM Studio server may be running)";
  return undefined;
}

interface Fixture {
  readonly home: string;
  readonly server: FakeLmStudioServer;
  readonly environment: NodeJS.ProcessEnv;
}

async function withFixture(
  models: ReadonlyArray<{ modelKey: string; path: string; maxContextLength?: number }>,
  run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-lms-row659-")));
  const lmHome = join(home, ".lmstudio");
  await mkdir(join(lmHome, ".internal"), { recursive: true });
  await mkdir(join(lmHome, "bin"), { recursive: true });
  // The production resolver finds `lms` in ~/.lmstudio/bin, where LM Studio installs it.
  await symlink(LMS!, join(lmHome, "bin", "lms"));
  await writeFile(join(lmHome, ".internal", "http-server-config.json"), JSON.stringify({ port: 1234 }));
  await writeFile(join(lmHome, ".internal", "http-server.json"), JSON.stringify({ port: 1234 }));
  // A disposable stand-in for the key file LM Studio writes for its CLI.
  await writeFile(join(lmHome, ".internal", "lms-key-2"), "orvlet-test-only");
  const server = await startFakeLmStudioServer({ port: 1234, models });
  try {
    await run({ home, server, environment: { HOME: home, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" } });
  } finally {
    await server.close();
    await rm(home, { recursive: true, force: true });
  }
}

const MODELS = [
  { modelKey: "qwen/qwen3-4b", path: "lmstudio-community/Qwen3-4B-GGUF/Qwen3-4B-Q4_K_M.gguf", maxContextLength: 40_960 },
];

test("real lms: context length, GPU offload, parallel predictions and idle TTL reach LM Studio's load request", async (t) => {
  const reason = await skipReason();
  if (reason) return t.skip(reason);
  await withFixture(MODELS, async ({ home, server, environment }) => {
    await loadLmStudioCliModel(
      {
        baseUrl: BASE_URL,
        model: "qwen/qwen3-4b",
        loadOptions: { contextLength: 8192, gpu: 0.5, parallel: 4, ttlSeconds: 600 },
      },
      { homeDirectory: home, environment, timeoutMs: 60_000 },
    );
    assert.equal(server.loads.length, 1, `one load request; RPC calls: ${server.rpcCalls.join(", ")}`);
    const [load] = server.loads;
    t.diagnostic(`loadModel creation parameter: ${JSON.stringify(load!.creationParameter)}`);
    t.diagnostic(`RPC calls: ${server.rpcCalls.join(", ")}`);
    assert.equal(load!.creationParameter.modelKey, "qwen/qwen3-4b");
    assert.equal(load!.creationParameter.ttlMs, 600_000);
    assert.equal(loadConfigField(load!, "llm.load.contextLength"), 8192);
    assert.equal(loadConfigField(load!, "llm.load.numParallelSessions"), 4);
    assert.deepEqual(
      JSON.parse(JSON.stringify(load!.creationParameter.loadConfigStack.layers.map((layer) => layer.layerName))),
      ["apiOverride"],
    );
    assert.equal(loadConfigField(load!, "llm.load.llama.acceleration.offloadRatio"), 0.5);
    // The CLI authenticated as the local CLI client against the scripted server only.
    assert.ok(server.authentications.every((entry) => entry.clientIdentifier === "lms-cli"));
    // The user's own LM Studio folder was never used: the CLI wrote its pointer into the temporary home.
    assert.equal((await readFile(join(home, ".lmstudio-home-pointer"), "utf8")).trim(), join(home, ".lmstudio"));
  });
});

test("real lms: a key that fuzzily matches another downloaded key loads the exact model without a prompt", async (t) => {
  const reason = await skipReason();
  if (reason) return t.skip(reason);
  // `lms load qwen/qwen3-4b` alone would open LM Studio's interactive picker here, because the
  // CLI's fuzzy match also selects qwen/qwen3-14b, and wait for a key press that never comes.
  const models = [
    { modelKey: "qwen/qwen3-14b", path: "lmstudio-community/Qwen3-14B-GGUF/Qwen3-14B-Q4_K_M.gguf" },
    { modelKey: "qwen/qwen3-4b", path: "lmstudio-community/Qwen3-4B-GGUF/Qwen3-4B-Q4_K_M.gguf" },
  ];
  await withFixture(models, async ({ home, server, environment }) => {
    const started = Date.now();
    await loadLmStudioCliModel(
      { baseUrl: BASE_URL, model: "qwen/qwen3-4b", loadOptions: { parallel: 2, ttlSeconds: 120 } },
      { homeDirectory: home, environment, timeoutMs: 30_000 },
    );
    assert.ok(Date.now() - started < 30_000);
    assert.deepEqual(
      server.loads.map((load) => load.creationParameter.modelKey),
      ["qwen/qwen3-4b"],
    );
    assert.equal(server.loads[0]!.creationParameter.ttlMs, 120_000);
    assert.equal(loadConfigField(server.loads[0]!, "llm.load.numParallelSessions"), 2);
  });
});

test("real lms: GPU off and max are passed as LM Studio's own offload values", async (t) => {
  const reason = await skipReason();
  if (reason) return t.skip(reason);
  for (const gpu of ["off", "max"] as const) {
    await withFixture(MODELS, async ({ home, server, environment }) => {
      await loadLmStudioCliModel(
        { baseUrl: BASE_URL, model: "qwen/qwen3-4b", loadOptions: { gpu } },
        { homeDirectory: home, environment, timeoutMs: 60_000 },
      );
      assert.equal(server.loads.length, 1);
      const ratio = loadConfigField(server.loads[0]!, "llm.load.llama.acceleration.offloadRatio");
      t.diagnostic(`--gpu ${gpu} → offloadRatio ${JSON.stringify(ratio)}`);
      assert.equal(ratio, gpu === "off" ? 0 : 1);
      assert.equal(server.loads[0]!.creationParameter.ttlMs, undefined);
    });
  }
});

// Opt-in live check against the user's real LM Studio (specs/provider-neutral-models.md, "Configure
// load"): Main's own load path, the real `lms` in ~/.lmstudio/bin and the real HOME, against LM
// Studio's server on 127.0.0.1:1234. The model must be downloaded and not loaded; every load made
// here is unloaded again. Nothing is downloaded.
//   ORVLET_LIVE_LMSTUDIO_CLI_MODEL=<model key from `lms ls`> \
//     pnpm exec tsx --test tests/lmstudio-cli-load-real-lms-row-659.test.ts
const LIVE_MODEL = process.env.ORVLET_LIVE_LMSTUDIO_CLI_MODEL?.trim();

interface LivePsEntry {
  readonly modelKey?: string;
  readonly identifier?: string;
  readonly path?: string;
  readonly contextLength?: number;
  readonly parallel?: number;
  readonly ttlMs?: number;
}

async function liveLms(args: readonly string[]): Promise<string> {
  const lms = join(homedir(), ".lmstudio", "bin", "lms");
  const { stdout } = await execFileAsync(lms, [...args], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

async function livePs(): Promise<LivePsEntry[]> {
  return JSON.parse(await liveLms(["ps", "--json"])) as LivePsEntry[];
}

/**
 * GPU offload is not in `lms ps --json`. LM Studio's llama.cpp engine runs one `llama-server` per
 * loaded instance, and its argv carries the layer count LM Studio chose (`--n-gpu-layers`). Only
 * that one number is read; nothing else from any process is kept or logged. This depends on LM
 * Studio's llama.cpp engine and a GGUF model: an MLX model has no such process, and the live check
 * then fails rather than passing without having observed the offload.
 */
async function liveGpuLayers(modelPath: string): Promise<number | undefined> {
  const { stdout } = await execFileAsync("/bin/ps", ["-axww", "-o", "args="], { maxBuffer: 16 * 1024 * 1024 });
  for (const line of stdout.split("\n")) {
    if (!line.includes("llama-server") || !line.includes(`/${modelPath} `)) continue;
    const match = /--n-gpu-layers (\d+)/u.exec(line);
    if (match) return Number(match[1]);
  }
  return undefined;
}

/**
 * `<architecture>.block_count` from a GGUF header (GGUF v2/v3 metadata, little-endian). Reads only
 * the first 32 MiB; the block count precedes the tokenizer arrays in practice.
 */
async function ggufBlockCount(path: string): Promise<number> {
  const handle = await open(path, "r");
  const buffer = Buffer.alloc(32 * 1024 * 1024);
  let size: number;
  try {
    ({ bytesRead: size } = await handle.read(buffer, 0, buffer.length, 0));
  } finally {
    await handle.close();
  }
  return ggufBlockCountFrom(buffer.subarray(0, size));
}

const GGUF_SCALAR_BYTES: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

function ggufBlockCountFrom(bytes: Buffer): number {
  if (bytes.toString("latin1", 0, 4) !== "GGUF") throw new Error("Not a GGUF file.");
  const version = bytes.readUInt32LE(4);
  if (version < 2) throw new Error(`GGUF version ${version} is not supported here.`);
  let offset = 8 + 8; // magic, version, tensor count
  const kvCount = Number(bytes.readBigUInt64LE(offset));
  offset += 8;
  const readString = () => {
    const length = Number(bytes.readBigUInt64LE(offset));
    offset += 8;
    const text = bytes.toString("utf8", offset, offset + length);
    offset += length;
    return text;
  };
  const skip = (type: number) => {
    if (type === 8) readString();
    else if (type === 9) {
      const elementType = bytes.readUInt32LE(offset);
      const count = Number(bytes.readBigUInt64LE(offset + 4));
      offset += 12;
      if (elementType in GGUF_SCALAR_BYTES) offset += GGUF_SCALAR_BYTES[elementType]! * count;
      else for (let index = 0; index < count; index += 1) skip(elementType);
    } else if (type in GGUF_SCALAR_BYTES) offset += GGUF_SCALAR_BYTES[type]!;
    else throw new Error(`Unknown GGUF value type ${type}.`);
  };
  for (let index = 0; index < kvCount; index += 1) {
    const key = readString();
    const type = bytes.readUInt32LE(offset);
    offset += 4;
    if (key.endsWith(".block_count") && (type === 4 || type === 5)) return bytes.readUInt32LE(offset);
    skip(type);
  }
  throw new Error("The GGUF header has no block_count.");
}

test("the GGUF reader finds block_count after strings and arrays", () => {
  const parts: Buffer[] = [];
  const u32 = (value: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
  const u64 = (value: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
  const str = (text: string) => Buffer.concat([u64(Buffer.byteLength(text)), Buffer.from(text)]);
  parts.push(Buffer.from("GGUF"), u32(3), u64(0), u64(3));
  parts.push(str("general.architecture"), u32(8), str("qwen3"));
  parts.push(str("tokenizer.ggml.tokens"), u32(9), u32(8), u64(2), str("a"), str("bc"));
  parts.push(str("qwen3.block_count"), u32(4), u32(28));
  assert.equal(ggufBlockCountFrom(Buffer.concat(parts)), 28);
  assert.throws(() => ggufBlockCountFrom(Buffer.from("NOPE0000")), /Not a GGUF/u);
});

test(
  "live LM Studio: Configure load options reach a real loaded model (context, parallel, TTL, GPU offload)",
  { skip: !LIVE_MODEL && "set ORVLET_LIVE_LMSTUDIO_CLI_MODEL to a downloaded LM Studio model key to run against a real LM Studio" },
  async (t) => {
    const status = JSON.parse(await liveLms(["server", "status", "--json"])) as { running?: boolean; port?: number };
    assert.deepEqual({ running: status.running, port: status.port }, { running: true, port: 1234 }, "LM Studio's server runs on 1234");
    const listed = JSON.parse(await liveLms(["ls", "--json", "--llm"])) as Array<{ modelKey?: string; path?: string; deviceIdentifier?: unknown }>;
    const local = listed.filter((entry) => entry.modelKey === LIVE_MODEL && entry.deviceIdentifier === null);
    assert.equal(local.length, 1, `${LIVE_MODEL} is downloaded once on this Mac`);
    const modelPath = local[0]!.path!;
    if ((await livePs()).some((entry) => entry.modelKey === LIVE_MODEL)) {
      return t.skip(`${LIVE_MODEL} is already loaded; unload it in LM Studio first so this check leaves LM Studio as it was`);
    }

    const loadWith = async (loadOptions: { contextLength?: number; gpu?: number | "off" | "max"; parallel?: number; ttlSeconds?: number }) => {
      const started = Date.now();
      await loadLmStudioCliModel({ baseUrl: BASE_URL, model: LIVE_MODEL!, loadOptions }, { timeoutMs: 5 * 60_000 });
      const loaded = (await livePs()).filter((entry) => entry.modelKey === LIVE_MODEL);
      assert.equal(loaded.length, 1, "exactly one loaded instance of the model");
      const layers = await liveGpuLayers(modelPath);
      t.diagnostic(
        `options ${JSON.stringify(loadOptions)} → lms ps: contextLength ${loaded[0]!.contextLength}, parallel ${loaded[0]!.parallel}, ttlMs ${loaded[0]!.ttlMs}; llama-server --n-gpu-layers ${layers}; ${Date.now() - started} ms`,
      );
      return { instance: loaded[0]!, layers };
    };
    const unload = async () => {
      for (const entry of (await livePs()).filter((item) => item.modelKey === LIVE_MODEL)) {
        await liveLms(["unload", entry.identifier!]);
      }
      assert.equal((await livePs()).some((entry) => entry.modelKey === LIVE_MODEL), false, "the model is unloaded again");
    };

    try {
      const half = await loadWith({ contextLength: 8192, gpu: 0.5, parallel: 4, ttlSeconds: 600 });
      assert.equal(half.instance.contextLength, 8192);
      assert.equal(half.instance.parallel, 4);
      assert.equal(half.instance.ttlMs, 600_000);
      await unload();
      const off = await loadWith({ gpu: "off" });
      await unload();
      const max = await loadWith({ gpu: "max", contextLength: 4096, parallel: 1, ttlSeconds: 120 });
      assert.equal(max.instance.contextLength, 4096);
      assert.equal(max.instance.parallel, 1);
      assert.equal(max.instance.ttlMs, 120_000);
      await unload();
      if (half.layers === undefined || off.layers === undefined || max.layers === undefined) {
        t.diagnostic("No llama-server process was found for this model (not LM Studio's llama.cpp engine); GPU offload was not observed.");
        assert.fail("GPU offload could not be observed for this model");
      }
      assert.equal(off.layers, 0, "--gpu off offloads no layers");
      // `--gpu max` is llama.cpp's "all layers" sentinel (999999), so it cannot give the layer count.
      // llama.cpp offloads up to `block_count + 1` layers (the repeating blocks and the output layer);
      // the count is read from the GGUF header of the very file LM Studio loaded (read only).
      const blocks = await ggufBlockCount(join(homedir(), ".lmstudio", "models", modelPath));
      const offloadable = blocks + 1;
      t.diagnostic(`GGUF block_count ${blocks}: ${offloadable} offloadable layers; --gpu 0.5 gave ${half.layers}`);
      assert.ok(max.layers >= offloadable, "--gpu max offloads every layer");
      assert.ok(Math.abs(half.layers - offloadable / 2) <= 1, `--gpu 0.5 offloads half of ${offloadable} layers (±1 for rounding)`);
    } finally {
      await unload().catch(() => {});
    }
  },
);

// Always-run checks of the exact-path lookup (no lms needed).
function scriptedDependencies(listed: string | Error) {
  const spawned: string[][] = [];
  return {
    spawned,
    dependencies: {
      fetchImpl: async () =>
        new Response(JSON.stringify({ models: [{ type: "llm", key: "qwen/qwen3-4b" }] }), { status: 200 }),
      resolveExecutable: async () => "/fake/lms",
      readStatus: async (_executable: string, args: readonly string[]) => {
        if (args[0] !== "ls") return JSON.stringify({ running: true, port: 1234 });
        if (listed instanceof Error) throw listed;
        return listed;
      },
      spawnProcess: ((_file: string, args: string[]) => {
        spawned.push([...args]);
        throw new Error("must not spawn");
      }) as unknown as typeof spawn,
    },
  };
}

const ONLY_PARALLEL = { baseUrl: BASE_URL, model: "qwen/qwen3-4b", loadOptions: { parallel: 2 } };

test("the load is refused before spawning when the CLI lists the model only on another device", async () => {
  const { spawned, dependencies } = scriptedDependencies(
    JSON.stringify([{ type: "llm", modelKey: "qwen/qwen3-4b", path: "a/b.gguf", deviceIdentifier: "peer-1" }]),
  );
  await assert.rejects(loadLmStudioCliModel(ONLY_PARALLEL, dependencies), /not downloaded on this Mac/u);
  assert.deepEqual(spawned, []);
});

test("the load is refused before spawning when the model has two local copies", async () => {
  const { spawned, dependencies } = scriptedDependencies(
    JSON.stringify([
      { type: "llm", modelKey: "qwen/qwen3-4b", path: "a/one.gguf", deviceIdentifier: null },
      { type: "llm", modelKey: "qwen/qwen3-4b", path: "b/two.gguf", deviceIdentifier: null },
    ]),
  );
  await assert.rejects(loadLmStudioCliModel(ONLY_PARALLEL, dependencies), /more than one local copy/u);
  assert.deepEqual(spawned, []);
});

test("the load is refused before spawning when the CLI cannot list models or lists garbage", async () => {
  for (const listed of [new Error("exit 1"), "not json", JSON.stringify({ models: [] })]) {
    const { spawned, dependencies } = scriptedDependencies(listed);
    await assert.rejects(loadLmStudioCliModel(ONLY_PARALLEL, dependencies), /settings were not applied/u);
    assert.deepEqual(spawned, []);
  }
});
