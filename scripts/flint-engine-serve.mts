// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2135: starts the Orvlet Engine through Main's own supervision protocol, loads one model from the
// models folder and keeps it serving on its loopback port until stopped. It writes {port, model} to --info
// and the engine's access token to --token-file (mode 0600), never to stdout. Use with
// scripts/flint-speed-receipt.mjs: --engine orvlet=http://127.0.0.1:PORT/v1 --key orvlet=<variable holding the token>.
// Run: pnpm exec tsx scripts/flint-engine-serve.mts --engine <orvlet-engine binary> --models ~/.orvlet/models --match flint-int4 --info i.json --token-file t
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const { values } = parseArgs({ options: { engine: { type: "string" }, models: { type: "string" }, match: { type: "string" }, info: { type: "string" }, "token-file": { type: "string" }, state: { type: "string" }, context: { type: "string" } } });
if (!values.engine || !values.models || !values.match || !values.info || !values["token-file"]) throw new Error("--engine, --models, --match, --info and --token-file are required");
const token = randomBytes(32).toString("hex");
const quiet = { info: () => {}, warn: (message: string) => console.error(message), error: (message: string) => console.error(message) };
const engine = await startOrvletEngineProcess({
  executablePath: values.engine,
  token,
  engineOptions: { idleUnloadSeconds: 0, promptReuse: true, modelsDirectory: values.models, ...(values.state ? { stateDirectory: values.state } : {}) } as never,
  logger: quiet as never,
  startTimeoutMs: 120_000,
});
await engine.request("configure", { modelsDirectory: values.models }).catch(() => undefined);
const models = (await engine.request("listModels", { refresh: true })) as Array<{ id: string }>;
const model = models.find((entry) => entry.id.includes(values.match!));
if (!model) throw new Error(`No model matching ${values.match} in ${values.models}`);
await engine.request("load", { model: model.id, ...(values.context ? { contextTokens: Number(values.context) } : {}) }, { timeoutMs: 30 * 60_000 });
await mkdir(dirname(values["token-file"]), { recursive: true });
await writeFile(values["token-file"], token, { mode: 0o600 });
await chmod(values["token-file"], 0o600);
await writeFile(values.info, JSON.stringify({ port: engine.port, model: model.id, pid: engine.pid, version: engine.version }));
console.log(`engine serving ${model.id} on 127.0.0.1:${engine.port}`);
const stop = async () => {
  await engine.stop().catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
setInterval(() => {}, 1 << 30);
