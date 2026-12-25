// Row 2813 (specs/model-studio-finetune-api-row2813.md): the loopback server through Main's supervisor with a fake trainer:
// keys, file upload, job creation, status, cancel, and OpenAI-shaped errors. Real HTTP on 127.0.0.1; no model or network.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-ftapi-"));
after(() => rm(root, { recursive: true, force: true }));
const LINE = "orvlet/base";

async function harness() {
  const modelFolder = join(root, "base-model");
  await mkdir(modelFolder, { recursive: true });
  await writeFile(join(modelFolder, "config.json"), JSON.stringify({ model_type: "llama", hidden_size: 64, num_hidden_layers: 2, intermediate_size: 128, vocab_size: 1000 }));
  const folder = join(root, "py");
  await mkdir(folder, { recursive: true });
  const python = join(folder, "python3");
  await writeFile(python, `#!${process.execPath}\n${await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8")}`);
  await chmod(python, 0o755);
  await writeFile(join(folder, "fake-train-python.mode.json"), JSON.stringify({ validate: true, stepMs: 60 }));
  const worker = join(root, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const models: OrvletEngineModel[] = [{ id: LINE, name: "Base model", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 8000, kind: "chat", readiness: "", license: { id: "mit", name: "MIT", category: "permissive", requiresAcceptance: false, summary: "" } }];
  const supervisor = createTrainingSupervisor({
    dataRoot: join(root, "data"), workerScript: worker, converterScript: undefined, engineExecutable: null, env: process.env, logger: { info: () => {}, warn: () => {} },
    models: async () => models, modelsDirectory: async () => join(root, "data", "models"), networkEnv: async () => ({}), totalMemoryBytes: 64 * 1024 ** 3, pythonCandidates: [], sampleAvailableMemory: async () => 50,
  } as never);
  assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
  return supervisor;
}

const jsonl = `${Array.from({ length: 24 }, (_, i) => JSON.stringify({ messages: [{ role: "user", content: `Question ${i}?` }, { role: "assistant", content: `Answer ${i}.` }] })).join("\n")}\n`;
function multipart(parts: { name: string; value: string; filename?: string }[]) {
  const boundary = "----orvlet-test";
  const body = parts.map((p) => `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename ? `; filename="${p.filename}"` : ""}\r\n\r\n${p.value}\r\n`).join("") + `--${boundary}--\r\n`;
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

test("keys gate the API; a file and a job flow through OpenAI-shaped endpoints into a real Orvlet job", async () => {
  const supervisor = await harness();
  assert.equal((await supervisor.handle({ op: "getFineTuneApi" })).fineTuneApi!.enabled, false, "nothing listens by default");
  const created = (await supervisor.handle({ op: "createFineTuneApiKey", name: "my script" })).fineTuneApi!;
  assert.match(created.newKey!, /^orvlet-ft-[0-9a-f]{64}$/u);
  const on = (await supervisor.handle({ op: "setFineTuneApi", enabled: true })).fineTuneApi!;
  assert.match(on.baseUrl!, /^http:\/\/127\.0\.0\.1:\d+\/v1$/u);
  const call = (path: string, init: RequestInit = {}, key: string | null = created.newKey ?? null) => fetch(`${on.baseUrl!.replace(/\/v1$/u, "")}${path}`, { ...init, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(init.headers as Record<string, string> | undefined) } });

  assert.equal((await call("/v1/fine_tuning/jobs", {}, null)).status, 401);
  const wrong = await call("/v1/fine_tuning/jobs", {}, "orvlet-ft-nope");
  assert.equal(wrong.status, 401);
  assert.equal(((await wrong.json()) as { error: { code: string } }).error.code, "invalid_api_key");

  const form = multipart([{ name: "purpose", value: "fine-tune" }, { name: "file", value: jsonl, filename: "support.jsonl" }]);
  const upload = await call("/v1/files", { method: "POST", body: form.body, headers: { "content-type": form.type } });
  assert.equal(upload.status, 200);
  const file = (await upload.json()) as { id: string; object: string; bytes: number; purpose: string };
  assert.equal(file.object, "file");
  assert.equal(file.purpose, "fine-tune");
  assert.equal(file.bytes, Buffer.byteLength(jsonl));
  assert.equal(((await (await call(`/v1/files/${file.id}`)).json()) as { id: string }).id, file.id);

  const bad = multipart([{ name: "purpose", value: "assistants" }, { name: "file", value: jsonl, filename: "x.jsonl" }]);
  assert.equal((await call("/v1/files", { method: "POST", body: bad.body, headers: { "content-type": bad.type } })).status, 400);
  const notJsonl = multipart([{ name: "purpose", value: "fine-tune" }, { name: "file", value: "not json\n", filename: "x.jsonl" }]);
  assert.equal(((await (await call("/v1/files", { method: "POST", body: notJsonl.body, headers: { "content-type": notJsonl.type } })).json()) as { error: { code: string } }).error.code, "invalid_file_format");

  const missing = await call("/v1/fine_tuning/jobs", { method: "POST", body: JSON.stringify({ training_file: file.id, model: "gpt-4o-mini" }), headers: { "content-type": "application/json" } });
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { error: { code: string } }).error.code, "model_not_found");

  const make = await call("/v1/fine_tuning/jobs", { method: "POST", body: JSON.stringify({ training_file: file.id, model: LINE, suffix: "Support Bot", hyperparameters: { n_epochs: 1, batch_size: 4 } }), headers: { "content-type": "application/json" } });
  assert.equal(make.status, 200);
  const job = (await make.json()) as { id: string; object: string; status: string; model: string; metadata: { orvlet_job: string } };
  assert.equal(job.object, "fine_tuning.job");
  assert.match(job.id, /^ftjob-/u);
  assert.ok(["queued", "running"].includes(job.status));

  let finished: { status: string; fine_tuned_model: string | null } = job as never;
  for (let tries = 0; tries < 300 && !["succeeded", "failed", "cancelled"].includes(finished.status); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    finished = (await (await call(`/v1/fine_tuning/jobs/${job.id}`)).json()) as typeof finished;
  }
  assert.equal(finished.status, "succeeded", JSON.stringify(finished));
  assert.match(finished.fine_tuned_model!, new RegExp(`^ft:${LINE}:support-bot:`, "u"));
  const adapters = (await supervisor.handle({ op: "state" })).state!.adapters.map((view) => view.record.id);
  assert.ok(adapters.includes(job.metadata.orvlet_job), "the job is an ordinary Orvlet adapter");
  assert.equal(((await (await call("/v1/fine_tuning/jobs")).json()) as { data: unknown[] }).data.length, 1);
  assert.equal((await call("/v1/fine_tuning/jobs/ftjob-nope")).status, 404);

  // A second job is cancelled while it runs.
  const second = (await (await call("/v1/fine_tuning/jobs", { method: "POST", body: JSON.stringify({ training_file: file.id, model: LINE, hyperparameters: { n_epochs: 20 } }), headers: { "content-type": "application/json" } })).json()) as { id: string };
  const cancelled = (await (await call(`/v1/fine_tuning/jobs/${second.id}/cancel`, { method: "POST" })).json()) as { status: string };
  let state = cancelled.status;
  for (let tries = 0; tries < 200 && state !== "cancelled"; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    state = ((await (await call(`/v1/fine_tuning/jobs/${second.id}`)).json()) as { status: string }).status;
  }
  assert.equal(state, "cancelled");

  assert.equal((await supervisor.handle({ op: "revokeFineTuneApiKey", id: created.keys[0]!.id })).fineTuneApi!.keys.length, 0);
  assert.equal((await call("/v1/fine_tuning/jobs")).status, 401, "a revoked key stops working");
  assert.equal((await supervisor.handle({ op: "setFineTuneApi", enabled: false })).fineTuneApi!.enabled, false);
  await assert.rejects(fetch(`${on.baseUrl!}/fine_tuning/jobs`), "nothing listens after it is turned off");
  await supervisor.dispose();
});
