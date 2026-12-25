// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Ledger row 635 (specs/provider-neutral-models.md, "llama.cpp in router mode"): Orvlet's Local
// models operations against a real llama.cpp router (`llama-server` started without a model), with
// a Hugging Face cache that exists only for this test. The router does the download; Orvlet stays a
// client. Detection reports router management, Download (`POST /models`) follows the router until
// the model is downloaded, discovery marks the cache entry deletable (`source: "cache"`,
// `can_remove: true`), the GGUF lands in the isolated `models--<owner>--<repo>` cache folder, and
// Delete (`DELETE /models?model=…`) removes it from the router's list and the GGUF from the cache.
// Deleting a model the router does not have reports an error. Opt-in: it downloads a small public
// model from Hugging Face.
//   ORVLET_LLAMA_CPP_ROUTER_BINARY=/opt/homebrew/bin/llama-server \
//   ORVLET_LLAMA_CPP_ROUTER_LIVE_MODEL=ggml-org/tinygemma3-GGUF:Q8_0 \
//     pnpm exec tsx --test packages/services/test/llamaCppRouterHfCacheLive.v153-row635.test.ts
// Isolation: HOME, HF_HOME, HF_HUB_CACHE, LLAMA_CACHE and XDG_CACHE_HOME all point into a new
// temporary folder, HF tokens are removed from the server's environment, and the server listens only
// on 127.0.0.1. The user's ~/.cache/huggingface is never read or written by this test.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createLocalRuntimeOperations,
  type LocalModelPullState,
} from "../src/model-provider/providerLocalRuntimeOperations.js";
import { discoverProviderModels } from "../src/model-provider/providerModelDiscovery.js";

const BINARY = process.env.ORVLET_LLAMA_CPP_ROUTER_BINARY ?? "";
const MODEL = process.env.ORVLET_LLAMA_CPP_ROUTER_LIVE_MODEL ?? "";
const EVIDENCE_OUT = process.env.ORVLET_LLAMA_CPP_ROUTER_EVIDENCE_OUT ?? "";
const skip = BINARY && existsSync(BINARY) && /^[\w.-]+\/[\w.-]+(?::[\w.-]+)?$/u.test(MODEL)
  ? false
  : "opt-in: needs ORVLET_LLAMA_CPP_ROUTER_BINARY (llama-server) and ORVLET_LLAMA_CPP_ROUTER_LIVE_MODEL (owner/repo:QUANT)";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (accept(last)) return last;
    } catch {
      // The server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label}: last value ${JSON.stringify(last)}`);
}

async function filesUnder(folder: string): Promise<string[]> {
  if (!existsSync(folder)) return [];
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1))
    .sort();
}

test("a real llama.cpp router downloads into and deletes from an isolated Hugging Face cache", { skip, timeout: 600_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-llamacpp-hf-cache-")));
  const home = join(root, "home");
  const hub = join(root, "hf", "hub");
  await mkdir(home, { recursive: true });
  await mkdir(hub, { recursive: true });
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    HF_HOME: join(root, "hf"),
    HF_HUB_CACHE: hub,
    LLAMA_CACHE: hub,
    XDG_CACHE_HOME: join(home, ".cache"),
    LANG: "en_US.UTF-8",
  };
  const serverLog: string[] = [];
  const server: ChildProcess = spawn(
    BINARY,
    ["--host", "127.0.0.1", "--port", String(port), "--models-max", "1", "--no-models-autoload"],
    { env, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  server.stdout?.on("data", (chunk) => serverLog.push(String(chunk)));
  server.stderr?.on("data", (chunk) => serverLog.push(String(chunk)));
  const stop = () => {
    if (server.pid && server.exitCode === null) {
      try {
        process.kill(-server.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  };
  const evidence: Record<string, unknown> = { model: MODEL, binary: BINARY, origin, cacheRoot: root };
  const [owner, repoAndQuant] = MODEL.split("/") as [string, string];
  const repo = repoAndQuant.split(":")[0]!;
  const repoFolder = join(hub, `models--${owner}--${repo}`);
  try {
    const props = await until(
      async () => (await fetch(`${origin}/props`)).json() as Promise<Record<string, unknown>>,
      (value) => value.role === "router",
      "the router answers /props",
      60_000,
    );
    evidence.props = { role: props.role, build_info: props.build_info };

    const operations = createLocalRuntimeOperations({
      candidates: [{ templateId: "llama-cpp", name: "llama.cpp", baseUrl: `${origin}/v1`, apiType: "openai-chat-completions" }],
    });
    const [status] = await operations.listLocalRuntimes();
    assert.equal(status?.runtime, "llama.cpp");
    assert.equal(status?.management.pull, true, "a router offers Download");
    assert.equal(status?.management.cancelPull, true, "a router offers Cancel");
    assert.equal(status?.management.delete, true, "a router offers Delete");
    assert.equal(status?.models.some((model) => model.modelId === MODEL), false, "the isolated cache starts without the model");
    assert.deepEqual(await filesUnder(hub), [], "the isolated cache starts empty");

    // Download through the router and follow it until the router reports it downloaded.
    const states: LocalModelPullState[] = [];
    const subscription = operations.onDidChangeLocalModelPull((state) => states.push(state));
    const started = Date.now();
    const target = { baseUrl: `${origin}/v1`, model: MODEL, runtime: "llama.cpp" as const };
    try {
      const pull = await operations.pullLocalModel(target);
      assert.equal(pull.state, "running");
      await until(async () => states.at(-1), (state) => state !== undefined && state.state !== "running", "the download finishes", 480_000);
    } finally {
      subscription.dispose();
    }
    const finished = states.at(-1)!;
    evidence.download = {
      seconds: (Date.now() - started) / 1000,
      statuses: [...new Set(states.map((state) => `${state.state}:${state.status}`))],
      reportedBytes: states.some((state) => state.totalBytes !== undefined),
    };
    assert.equal(finished.state, "succeeded", `download finished as ${JSON.stringify(finished)}`);
    assert.ok(states.some((state) => state.state === "running" && state.status === "Downloading"), "the page saw the download in progress");

    const downloadedFiles = await filesUnder(repoFolder);
    evidence.cacheAfterDownload = downloadedFiles;
    const quant = repoAndQuant.split(":")[1];
    const modelGguf = downloadedFiles.find(
      (file) => file.startsWith("snapshots/") && file.endsWith(".gguf") && !file.includes("mmproj") && (!quant || file.includes(quant)),
    );
    assert.ok(modelGguf, `the router stored the GGUF in the isolated cache (${downloadedFiles.join(", ")})`);

    // Discovery and the Local models page see the cache entry as deletable.
    const discovered = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
    const entry = discovered.models.find((model) => model.modelId === MODEL);
    evidence.discovered = entry ? { modelId: entry.modelId, llamaCppSource: entry.llamaCppSource, deletable: entry.deletable } : null;
    assert.equal(entry?.llamaCppSource, "cache");
    assert.equal(entry?.deletable, true);
    const [afterDownload] = await operations.listLocalRuntimes();
    assert.equal(afterDownload?.models.find((model) => model.modelId === MODEL)?.deletable, true);

    // Delete through the router: gone from its list and the GGUF gone from the cache.
    await operations.deleteLocalModel(target);
    const listed = await until(
      async () => ((await (await fetch(`${origin}/models`)).json()) as { data: Array<{ id: string }> }).data.map((model) => model.id),
      (ids) => !ids.includes(MODEL),
      "the router no longer lists the deleted model",
      30_000,
    );
    const remaining = await filesUnder(repoFolder);
    evidence.routerModelsAfterDelete = listed;
    evidence.cacheAfterDelete = remaining;
    assert.equal(remaining.includes(modelGguf), false, "the model GGUF is removed from the cache");
    const [afterDelete] = await operations.listLocalRuntimes();
    assert.equal(afterDelete?.models.some((model) => model.modelId === MODEL), false);

    // A model the router does not have is an error, never a silent success.
    await assert.rejects(operations.deleteLocalModel({ ...target, model: `${owner}/orvlet-missing-${port}-GGUF:Q8_0` }), /Could not delete/u);
    evidence.missingDeleteRejected = true;
  } finally {
    stop();
    evidence.serverLogTail = serverLog.join("").split("\n").slice(-20);
    if (EVIDENCE_OUT) await writeFile(EVIDENCE_OUT, `${JSON.stringify(evidence, null, 2)}\n`);
    await rm(root, { recursive: true, force: true });
  }
});
