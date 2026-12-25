// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// A real small local model for the row 1520 tests: the release Orvlet Engine serves an MLX model from
// the Hugging Face cache already on this Mac (nothing is downloaded), and a loopback proxy adds the
// engine token so no key is written into the agent's configuration. The proxy records when each
// streamed chunk arrives. Opt-in with ORVLET_EMBED_REAL_MODEL=1.
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { join } from "node:path";
import { engineModels, liveEngineBinary, liveModelHome, loadModel, modelOnDisk, startLiveEngine, type LiveEngine } from "../../../../tests/support/engineLiveHarness.ts";

export const REAL_MODEL = process.env.ORVLET_EMBED_MODEL ?? "mlx-community/Qwen3-4B-Instruct-2507-4bit";

/** Why the real-model run is skipped, or false when it can run. */
export async function realModelSkip(): Promise<string | false> {
  if (process.env.ORVLET_EMBED_REAL_MODEL !== "1") return "set ORVLET_EMBED_REAL_MODEL=1";
  if (!(await liveEngineBinary())) return "no engine binary";
  return modelOnDisk(REAL_MODEL) ? false : `no ${REAL_MODEL}`;
}

export interface Proxy {
  port: number;
  streams: Array<{ startedAt: number; chunkTimes: number[] }>;
  close(): Promise<void>;
}

/** Forwards /v1 to the engine with its token and records streamed chunk times. */
export async function startProxy(engine: LiveEngine): Promise<Proxy> {
  const target = new URL(engine.baseUrl);
  const streams: Proxy["streams"] = [];
  const server: Server = createServer((incoming, outgoing) => {
    const record = { startedAt: Date.now(), chunkTimes: [] as number[] };
    const upstream = httpRequest({
      host: target.hostname,
      port: target.port,
      method: incoming.method,
      path: incoming.url,
      headers: { ...incoming.headers, host: `${target.hostname}:${target.port}`, authorization: `Bearer ${engine.token}` },
    }, (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      if (String(response.headers["content-type"]).includes("event-stream")) streams.push(record);
      response.on("data", (chunk: Buffer) => {
        record.chunkTimes.push(Date.now() - record.startedAt);
        outgoing.write(chunk);
      });
      response.on("end", () => outgoing.end());
    });
    upstream.on("error", () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    streams,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}


export interface RealModel {
  modelId: string;
  proxy: Proxy;
  /** Writes an Orvlet provider configuration for the model into `home`. */
  configure(home: string): Promise<void>;
  close(): Promise<void>;
}

export async function startRealModel(): Promise<RealModel> {
  const models = await liveModelHome([REAL_MODEL]);
  let engine: LiveEngine | undefined;
  let proxy: Proxy | undefined;
  try {
    engine = await startLiveEngine((await liveEngineBinary())!, models.home);
    const modelId = (await engineModels(engine)).find((entry) => entry.id.startsWith(REAL_MODEL))?.id;
    if (!modelId) throw new Error("The engine does not list the model.");
    await loadModel(engine, modelId);
    proxy = await startProxy(engine);
    const port = proxy.port;
    const running = engine;
    const runningProxy = proxy;
    return {
      modelId,
      proxy,
      configure: async (home) => {
        await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
        await writeFile(join(home, ".orvlet", "v2", "provider_config.json"), JSON.stringify({
          schemaVersion: 1,
          config: {
            providerConfigRules: { providerRules: [{
              providerId: "local-engine",
              templateId: "local-openai-compatible",
              providerName: "Local engine",
              enabled: true,
              config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }, personalModelIds: [modelId] },
            }] },
            modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
            defaultModelSelection: { providerId: "local-engine", modelId },
          },
        }));
      },
      close: async () => {
        await runningProxy.close();
        await running.stop();
        await models.dispose();
      },
    };
  } catch (error) {
    await proxy?.close();
    await engine?.stop();
    await models.dispose();
    throw error;
  }
}
