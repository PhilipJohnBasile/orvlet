import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import test from "node:test";
import { lmStudioSpeculativeLoadRequestSchema } from "../packages/shared/src/lmStudioSpeculativeLoad.ts";
import { buildLmStudioSpeculativeLoadArgs } from "../packages/desktop/src/main/lmStudioSpeculativeLoadArgs.ts";
import { loadLmStudioCliModel, loadLmStudioSpeculativeModel, runLmStudioCli } from "../packages/desktop/src/main/lmStudioSpeculativeLoad.ts";

/** Stands in for the read-only `lms` commands Main runs before a load. */
function readLms(modelKeys: readonly string[], running = true) {
  return async (_executable: string, args: readonly string[]) =>
    args[0] === "ls"
      ? JSON.stringify(modelKeys.map((modelKey) => ({ type: "llm", modelKey, path: `models/${modelKey}/model.gguf`, deviceIdentifier: null })))
      : JSON.stringify({ running, port: 1234 });
}

test("the IPC request schema is strict and rejects invalid speculative options", () => {
  assert.equal(lmStudioSpeculativeLoadRequestSchema.safeParse({
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen/main",
    speculative: { mode: "mtp", maxTokens: 4, minTokens: 2, minContinueProbability: 0.25 },
  }).success, true);
  assert.equal(lmStudioSpeculativeLoadRequestSchema.safeParse({
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen/main",
    speculative: { mode: "simple", maxTokens: 4 },
  }).success, false);
  assert.equal(lmStudioSpeculativeLoadRequestSchema.safeParse({
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen/main",
    speculative: { mode: "mtp", maxTokens: 2, minTokens: 3 },
  }).success, false);
  assert.equal(lmStudioSpeculativeLoadRequestSchema.safeParse({
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen/main",
    speculative: { mode: "mtp", unreviewed: true },
  }).success, false);
});

test("Draft MTP arguments carry the selected model and every supported tuning option", () => {
  assert.deepEqual(
    buildLmStudioSpeculativeLoadArgs({
      model: "qwen/qwen3.8-27b",
      baseUrl: "http://127.0.0.1:1234/v1",
      speculative: { mode: "mtp", maxTokens: 4, minTokens: 2, minContinueProbability: 0.35 },
    }),
    [
      "load",
      "qwen/qwen3.8-27b",
      "--speculative-draft-mtp",
      "--speculative-draft-max-tokens",
      "4",
      "--speculative-draft-min-tokens",
      "2",
      "--speculative-draft-min-continue-probability",
      "0.35",
    ],
  );
});

test("Draft Simple requires a draft model and preserves it as one argv value", () => {
  assert.deepEqual(
    buildLmStudioSpeculativeLoadArgs({
      model: "org/main model",
      baseUrl: "http://localhost:1234/",
      speculative: { mode: "simple", draftModel: "org/draft $(no-shell)", maxTokens: 3 },
    }),
    [
      "load",
      "org/main model",
      "--speculative-draft-simple",
      "--speculative-draft-model",
      "org/draft $(no-shell)",
      "--speculative-draft-max-tokens",
      "3",
    ],
  );
  assert.throws(
    () => buildLmStudioSpeculativeLoadArgs({ model: "main", baseUrl: "http://localhost:1234", speculative: { mode: "simple" } } as never),
    /expected string, received undefined/,
  );
  assert.throws(
    () => buildLmStudioSpeculativeLoadArgs({ model: "main", baseUrl: "http://localhost:1234", speculative: { mode: "mtp", draftModel: "qwen/draft" } }),
    /Unrecognized key|draftModel|Invalid input/,
  );
});

test("the builder rejects invalid ranges, conflicting inputs, and unsafe target URLs", () => {
  const base = { model: "main", baseUrl: "http://localhost:1234", speculative: { mode: "mtp" as const } };
  assert.throws(() => buildLmStudioSpeculativeLoadArgs({ ...base, speculative: { mode: "mtp", maxTokens: 0 } }), />0/);
  assert.throws(() => buildLmStudioSpeculativeLoadArgs({ ...base, speculative: { mode: "mtp", maxTokens: 2, minTokens: 3 } }), /cannot exceed/);
  assert.throws(() => buildLmStudioSpeculativeLoadArgs({ ...base, speculative: { mode: "mtp", minContinueProbability: 1.1 } }), /<=1/);
  assert.throws(() => buildLmStudioSpeculativeLoadArgs({ ...base, model: "--help" }), /Main model/);
  assert.throws(() => buildLmStudioSpeculativeLoadArgs({ ...base, baseUrl: "http://user:secret@localhost:1234/v1" }), /without credentials/);
  assert.throws(() => buildLmStudioSpeculativeLoadArgs({ ...base, baseUrl: "http://localhost:1234/proxy/v1" }), /custom path/);
  assert.throws(() => buildLmStudioSpeculativeLoadArgs({ ...base, baseUrl: "http://192.168.1.44:1234/v1" }), /default local/);
  assert.throws(() => buildLmStudioSpeculativeLoadArgs({ ...base, baseUrl: "http://localhost:1235/v1" }), /port 1234/);
});

test("the desktop loader verifies downloaded LM Studio keys and spawns without shell or prompt approval", async () => {
  let requestedUrl: URL | null = null;
  let fetchInit: RequestInit | undefined;
  let spawned: { executable: string; args: string[]; options: Parameters<typeof spawn>[2] } | null = null;
  let statusCommand: { executable: string; args: readonly string[]; timeoutMs: number } | null = null;
  let listCommand: { executable: string; args: readonly string[]; timeoutMs: number } | null = null;
  const fetchImpl: typeof fetch = async (input, init) => {
    requestedUrl = new URL(input instanceof URL ? input.href : String(input));
    fetchInit = init;
    return new Response(JSON.stringify({ models: [
      { type: "llm", key: "qwen/qwen3-8b", loaded_instances: [] },
      { type: "llm", key: "qwen/qwen3-0.6b", loaded_instances: [] },
      { type: "embedding", key: "qwen/embed", loaded_instances: [] },
    ] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const spawnProcess = ((executable: string, args: string[], options: Parameters<typeof spawn>[2]) => {
    spawned = { executable, args: [...args], options };
    const child = new EventEmitter() as ChildProcess;
    child.kill = () => true;
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  }) as typeof spawn;

  await loadLmStudioSpeculativeModel(
    {
      model: "qwen3-8b",
      baseUrl: "http://127.0.0.1:1234/v1",
      speculative: { mode: "simple", draftModel: "qwen3-0.6b", maxTokens: 4, minTokens: 2 },
    },
    {
      fetchImpl,
      homeDirectory: "/test-home",
      environment: { PATH: "/usr/bin", HOME: "/test-home", LMSTUDIO_API_TOKEN: "must-not-be-forwarded" },
      resolveExecutable: async () => "/test-home/.lmstudio/bin/lms",
      readStatus: async (executable, args, _environment, timeoutMs) => {
        if (args[0] === "ls") {
          listCommand = { executable, args, timeoutMs };
          return readLms(["qwen/qwen3-8b", "qwen/qwen3-0.6b"])(executable, args);
        }
        statusCommand = { executable, args, timeoutMs };
        return JSON.stringify({ running: true, port: 1234 });
      },
      spawnProcess,
      timeoutMs: 1_000,
    },
  );

  assert.equal(requestedUrl?.href, "http://127.0.0.1:1234/api/v1/models");
  assert.equal(fetchInit?.method, "GET");
  assert.equal(fetchInit?.redirect, "error");
  assert.deepEqual(new Headers(fetchInit?.headers).get("authorization"), null);
  assert.deepEqual(statusCommand, {
    executable: "/test-home/.lmstudio/bin/lms",
    args: ["server", "status", "--json"],
    timeoutMs: 15_000,
  });
  assert.deepEqual(listCommand, {
    executable: "/test-home/.lmstudio/bin/lms",
    args: ["ls", "--json", "--llm"],
    timeoutMs: 10_000,
  });
  assert.equal(spawned?.executable, "/bin/sh");
  assert.deepEqual(spawned?.args.slice(-12), [
    "orvlet-parent-watchdog",
    "/test-home/.lmstudio/bin/lms",
    "load",
    "--exact",
    "models/qwen/qwen3-8b/model.gguf",
    "--speculative-draft-simple",
    "--speculative-draft-model",
    "qwen/qwen3-0.6b",
    "--speculative-draft-max-tokens",
    "4",
    "--speculative-draft-min-tokens",
    "2",
  ]);
  assert.equal(spawned?.options?.shell, false);
  assert.equal(spawned?.options?.detached, true);
  assert.deepEqual(spawned?.options?.stdio, ["ignore", "ignore", "ignore", "pipe"]);
  assert.equal(spawned?.options?.env?.LMSTUDIO_API_TOKEN, undefined);
  assert.equal(spawned?.args.includes("--yes"), false);
});

test("ordinary and speculative CLI load options share Main's single lms invocation", async () => {
  let spawned: { executable: string; args: string[] } | null = null;
  const spawnProcess = ((executable: string, args: string[]) => {
    spawned = { executable, args: [...args] };
    const child = new EventEmitter() as ChildProcess;
    child.kill = () => true;
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  }) as typeof spawn;
  await loadLmStudioCliModel(
    {
      model: "qwen3-8b",
      baseUrl: "http://127.0.0.1:1234/v1",
      loadOptions: { contextLength: 8192, gpu: 0.5, parallel: 2, ttlSeconds: 600 },
      speculative: { mode: "mtp", maxTokens: 4 },
    },
    {
      fetchImpl: async () => new Response(JSON.stringify({ models: [{ type: "llm", key: "qwen/qwen3-8b" }] }), { status: 200 }),
      resolveExecutable: async () => "/test-home/.lmstudio/bin/lms",
      readStatus: readLms(["qwen/qwen3-8b"]),
      spawnProcess,
      timeoutMs: 1_000,
    },
  );
  assert.equal(spawned?.executable, "/bin/sh");
  assert.deepEqual(spawned?.args.slice(-16), [
    "orvlet-parent-watchdog",
    "/test-home/.lmstudio/bin/lms",
    "load",
    "--exact",
    "models/qwen/qwen3-8b/model.gguf",
    "--context-length",
    "8192",
    "--gpu",
    "0.5",
    "--parallel",
    "2",
    "--ttl",
    "600",
    "--speculative-draft-mtp",
    "--speculative-draft-max-tokens",
    "4",
  ]);
});

test("the Main loader refuses a stopped local server before reading models or spawning", async () => {
  let fetched = false;
  let spawned = false;
  await assert.rejects(
    loadLmStudioCliModel(
      {
        model: "qwen/main",
        baseUrl: "http://127.0.0.1:1234/v1",
        loadOptions: { gpu: "max" },
      },
      {
        resolveExecutable: async () => "/fake/lms",
        readStatus: async () => JSON.stringify({ running: false, port: 1234 }),
        fetchImpl: async () => {
          fetched = true;
          return new Response(JSON.stringify({ models: [{ type: "llm", key: "qwen/main" }] }), { status: 200 });
        },
        spawnProcess: ((..._args) => {
          spawned = true;
          return new EventEmitter() as ChildProcess;
        }) as typeof spawn,
      },
    ),
    /server is not running on port 1234/u,
  );
  assert.equal(fetched, false);
  assert.equal(spawned, false);
});

test("the desktop loader refuses a missing draft model before spawning the CLI", async () => {
  let spawned = false;
  await assert.rejects(
    loadLmStudioSpeculativeModel(
      {
        model: "qwen/main",
        baseUrl: "http://localhost:1234/v1",
        speculative: { mode: "simple", draftModel: "qwen/missing" },
      },
      {
        fetchImpl: async () => new Response(JSON.stringify({ models: [{ type: "llm", key: "qwen/main" }] }), { status: 200 }),
        resolveExecutable: async () => "/fake/lms",
        readStatus: async () => JSON.stringify({ running: true, port: 1234 }),
        spawnProcess: ((_file, _args, _options) => {
          spawned = true;
          return new EventEmitter() as ChildProcess;
        }) as typeof spawn,
      },
    ),
    /not already present in LM Studio/,
  );
  assert.equal(spawned, false);
});

test("non-zero LM Studio CLI exits become a visible error without exposing process output", async () => {
  const spawnProcess = (() => {
    const child = new EventEmitter() as ChildProcess;
    child.kill = () => true;
    queueMicrotask(() => child.emit("close", 9, null));
    return child;
  }) as typeof spawn;
  await assert.rejects(
    runLmStudioCli("/fake/lms", ["load", "model"], { environment: {}, spawnProcess, timeoutMs: 1_000 }),
    /exit code 9.*Open LM Studio for details/,
  );
});
