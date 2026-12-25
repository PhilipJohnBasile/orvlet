import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseRemoteJob } from "../packages/desktop/src/main/training/externalTrainingProviderRow1562.ts";
import { ExternalTrainingServiceRow1562 } from "../packages/desktop/src/main/training/externalTrainingServiceRow1562.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import { trainingRequestSchema } from "../packages/shared/src/train-and-export/protocol.ts";

/**
 * A loopback server that speaks the openai-fine-tuning REST contract. It is a contract fixture: it
 * proves Orvlet's behavior, not any hosted provider's.
 */
interface Provider {
  readonly baseURL: string;
  readonly secret: string;
  requests: Array<{ method: string; url: string; auth: string | undefined; body: Buffer }>;
  status: string;
  trainedTokens: number | undefined;
  creates: number;
  cancels: number;
  jobId: string;
  fileId: string;
  failCreateByDropping: boolean;
  createStatus: number | undefined;
  authFails: boolean;
  cancelFlipsTo: string | undefined;
  artifact: Buffer | (() => Buffer);
  redirect: boolean;
  close(): Promise<void>;
}

async function startProvider(): Promise<Provider> {
  const state = {
    requests: [] as Provider["requests"],
    status: "queued",
    trainedTokens: undefined as number | undefined,
    creates: 0,
    cancels: 0,
    jobId: "ftjob-abc123",
    fileId: "file-xyz789",
    failCreateByDropping: false,
    createStatus: undefined as number | undefined,
    authFails: false,
    cancelFlipsTo: undefined as string | undefined,
    artifact: Buffer.alloc(0) as Buffer | (() => Buffer),
    redirect: false,
    createdFile: undefined as string | undefined,
  };
  const secret = "sk-test-secret-1234567890";
  const json = (response: ServerResponse, code: number, body: unknown) => {
    response.writeHead(code, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const jobBody = () => ({
    id: state.jobId,
    status: state.status,
    training_file: state.createdFile ?? state.fileId,
    ...(state.trainedTokens !== undefined ? { trained_tokens: state.trainedTokens } : {}),
    ...(state.status === "succeeded" ? { fine_tuned_model: "ft:base:org:orv:abc" } : {}),
    ...(state.status === "failed" ? { error: { message: `boom ${secret}`, code: "server_error" } } : {}),
  });
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      state.requests.push({ method: request.method ?? "", url: request.url ?? "", auth: request.headers.authorization, body });
      if (state.redirect) {
        response.writeHead(307, { location: "http://127.0.0.1:1/elsewhere" });
        response.end();
        return;
      }
      if (state.authFails || request.headers.authorization !== `Bearer ${secret}`) return json(response, 401, { error: { message: "Invalid API key", code: "invalid_api_key" } });
      const url = request.url ?? "";
      if (request.method === "POST" && url === "/v1/files") return json(response, 200, { id: state.fileId, object: "file" });
      if (request.method === "POST" && url === "/v1/fine_tuning/jobs") {
        state.creates += 1;
        state.createdFile = (JSON.parse(body.toString("utf8")) as { training_file: string }).training_file;
        if (state.createStatus) return json(response, state.createStatus, { error: { message: "You exceeded your current quota", code: "insufficient_quota" } });
        if (state.failCreateByDropping) {
          request.socket.destroy();
          return;
        }
        return json(response, 200, jobBody());
      }
      if (request.method === "GET" && url.startsWith("/v1/fine_tuning/jobs?")) {
        return json(response, 200, { data: state.creates > 0 ? [jobBody()] : [] });
      }
      if (request.method === "GET" && url === `/v1/fine_tuning/jobs/${state.jobId}`) return json(response, 200, jobBody());
      if (request.method === "POST" && url === `/v1/fine_tuning/jobs/${state.jobId}/cancel`) {
        state.cancels += 1;
        if (state.cancelFlipsTo) {
          state.status = state.cancelFlipsTo;
          return json(response, 409, { error: { message: "Job already completed", code: "conflict" } });
        }
        state.status = "cancelled";
        return json(response, 200, jobBody());
      }
      if (request.method === "GET" && url === `/v1/export/${state.jobId}`) {
        const bytes = typeof state.artifact === "function" ? state.artifact() : state.artifact;
        response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(bytes.length) });
        response.end(bytes);
        return;
      }
      json(response, 404, { error: { message: "not found" } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return Object.assign(state, {
    baseURL: `http://127.0.0.1:${port}/v1`,
    secret,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  }) as unknown as Provider;
}

function safetensors(tensors: Record<string, number[]>): Buffer {
  const header: Record<string, unknown> = {};
  let offset = 0;
  const data: Buffer[] = [];
  for (const [name, values] of Object.entries(tensors)) {
    const bytes = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
    header[name] = { dtype: "F32", shape: [values.length], data_offsets: [offset, offset + bytes.length] };
    offset += bytes.length;
    data.push(bytes);
  }
  const headerBytes = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(headerBytes.length));
  return Buffer.concat([length, headerBytes, ...data]);
}

const encryption = {
  async encrypt(value: string) { return Buffer.from(`sealed:${value}`).toString("base64"); },
  async decrypt(value: string) { return Buffer.from(value, "base64").toString("utf8").replace(/^sealed:/u, ""); },
};

const dataset = [
  { messages: [{ role: "user", content: "Say hi" }, { role: "assistant", content: "Hi" }] },
  { messages: [{ role: "user", content: "Say bye" }, { role: "assistant", content: "Bye" }] },
].map((row) => JSON.stringify(row)).join("\n") + "\n";

interface Harness {
  readonly provider: Provider;
  readonly root: string;
  readonly datasetPath: string;
  service(): ExternalTrainingServiceRow1562;
  cleanup(): Promise<void>;
  profileId: string;
}

async function harness(artifact: "provider-only" | "download" = "provider-only", price = 8): Promise<Harness> {
  const provider = await startProvider();
  const root = await mkdtemp(join(tmpdir(), "orvlet-external-training-"));
  const datasetPath = join(root, "train.jsonl");
  await writeFile(datasetPath, dataset);
  const services: ExternalTrainingServiceRow1562[] = [];
  const make = () => {
    const service = new ExternalTrainingServiceRow1562({ root: join(root, "external"), encryption, fetch, pollIntervalMs: 3_600_000 });
    services.push(service);
    return service;
  };
  const first = make();
  const saved = await first.saveProfile({
    profile: {
      label: "Loopback provider",
      baseURL: provider.baseURL,
      flavor: "openai-fine-tuning",
      pricePer1MTrainingTokensUSD: price,
      artifact: artifact === "provider-only" ? { kind: "provider-only" } : { kind: "adapter-download", pathTemplate: "/export/{jobId}", maxBytes: 1_000_000 },
    },
  });
  await first.saveCredential(saved.id, provider.secret);
  return {
    provider,
    root,
    datasetPath,
    profileId: saved.id,
    service: make,
    async cleanup() {
      await Promise.all(services.map((service) => service.dispose()));
      await provider.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function submitted(h: Harness, service: ExternalTrainingServiceRow1562, options: { budgetUSD?: number; epochs?: number } = {}) {
  const review = await service.review({ profileId: h.profileId, datasetPath: h.datasetPath });
  return service.submit({
    reviewId: review.id,
    uploadSHA256: review.sha256,
    confirmHost: review.host,
    baseModel: "base-model-1",
    epochs: options.epochs ?? 2,
    budgetUSD: options.budgetUSD ?? 5,
  });
}

test("upload review binds exact file identity; approval, host and budget gates refuse before any network call", async () => {
  const h = await harness();
  try {
    const service = h.service();
    const review = await service.review({ profileId: h.profileId, datasetPath: h.datasetPath });
    assert.equal(review.records, 2);
    assert.equal(review.sha256, createHash("sha256").update(dataset).digest("hex"));
    assert.equal(review.host, new URL(h.provider.baseURL).host);
    assert.match(review.retention, /keeps this file/u);
    const base = { reviewId: review.id, uploadSHA256: review.sha256, confirmHost: review.host, baseModel: "m", epochs: 1, budgetUSD: 1 };
    await assert.rejects(service.submit({ ...base, confirmHost: "evil.example" }), /destination host/u);
    await assert.rejects(service.submit({ ...base, uploadSHA256: "0".repeat(64) }), /does not match/u);
    await assert.rejects(service.submit({ ...base, budgetUSD: 0.0000001 }), /exceeds/u);
    await writeFile(h.datasetPath, `${dataset}${dataset}`);
    await assert.rejects(service.submit(base), /changed after the review/u);
    assert.equal(h.provider.requests.length, 0, "no request reached the provider");
    await writeFile(h.datasetPath, "not json\n");
    await assert.rejects(service.review({ profileId: h.profileId, datasetPath: h.datasetPath }), /not valid JSON/u);
    await writeFile(h.datasetPath, dataset);
    const fresh = await service.review({ profileId: h.profileId, datasetPath: h.datasetPath });
    const job = await service.submit({ ...base, reviewId: fresh.id, uploadSHA256: fresh.sha256 });
    assert.equal(job.state, "queued");
    await assert.rejects(service.submit({ ...base, reviewId: fresh.id, uploadSHA256: fresh.sha256 }), /already used/u, "a review is single use");
  } finally {
    await h.cleanup();
  }
});

test("submit uploads exactly the approved bytes, sends the credential only to the profile host and keeps it out of files", async () => {
  const h = await harness();
  try {
    const service = h.service();
    const job = await submitted(h, service);
    assert.equal(job.providerJobId, "ftjob-abc123");
    assert.equal(job.upload.providerFileId, "file-xyz789");
    const upload = h.provider.requests.find((request) => request.url === "/v1/files");
    assert.ok(upload);
    assert.ok(upload.body.includes(Buffer.from(dataset)), "the multipart body carries the exact approved file");
    assert.ok(h.provider.requests.every((request) => request.auth === `Bearer ${h.provider.secret}`));
    h.provider.status = "running";
    h.provider.trainedTokens = 10;
    const polled = await service.refresh(job.id);
    assert.equal(polled.state, "running");
    h.provider.status = "succeeded";
    const done = await service.refresh(job.id);
    assert.equal(done.state, "succeeded");
    assert.deepEqual(done.artifact, { kind: "provider-only", modelName: "ft:base:org:orv:abc" });
    await assert.rejects(service.fetchArtifact(job.id), /does not export weights/u);
    // History and secrets: nothing under the data root contains the secret in plaintext.
    const files: string[] = [];
    const walk = async (directory: string) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await walk(path);
        else files.push(path);
      }
    };
    await walk(join(h.root, "external"));
    for (const file of files) assert.ok(!(await readFile(file, "utf8")).includes(h.provider.secret), `${file} must not hold the secret`);
    assert.equal(((await stat(join(h.root, "external", "credentials.json"))).mode & 0o777), 0o600);
  } finally {
    await h.cleanup();
  }
});

test("a lost create response never resubmits; restart and reconcile adopt the one provider job", async () => {
  const h = await harness();
  try {
    h.provider.failCreateByDropping = true;
    const service = h.service();
    const job = await submitted(h, service);
    assert.equal(job.state, "submission-unconfirmed");
    assert.equal(job.upload.providerFileId, "file-xyz789");
    assert.equal(h.provider.creates, 1);
    await service.dispose();
    // A restarted Main reads the job from disk; polling and views never create anything.
    h.provider.failCreateByDropping = false;
    const restarted = h.service();
    await restarted.pollOnce();
    const view = await restarted.view();
    assert.equal(view.jobs[0]?.state, "submission-unconfirmed");
    assert.equal(h.provider.creates, 1, "restart did not resubmit");
    const adopted = await restarted.reconcile(job.id);
    assert.equal(adopted.providerJobId, "ftjob-abc123");
    assert.equal(adopted.state, "queued");
    assert.equal(h.provider.creates, 1, "reconcile did not create a job");
    await assert.rejects(restarted.abandon(job.id), /unconfirmed/u);
  } finally {
    await h.cleanup();
  }
});

test("reconcile with no provider match changes nothing and abandon is explicit and recorded", async () => {
  const h = await harness();
  try {
    h.provider.createStatus = undefined;
    h.provider.failCreateByDropping = true;
    const service = h.service();
    const job = await submitted(h, service);
    h.provider.creates = 0; // The provider lists no job (the create never took effect there).
    const same = await service.reconcile(job.id);
    assert.equal(same.state, "submission-unconfirmed");
    assert.ok(same.events.some((event) => event.kind === "reconcile-none"));
    const abandoned = await service.abandon(job.id);
    assert.equal(abandoned.state, "failed");
    assert.equal(abandoned.stopReason, "abandoned");
    assert.ok(abandoned.events.some((event) => event.kind === "abandoned"));
  } finally {
    await h.cleanup();
  }
});

test("a job written as submitting before a crash is classified on restart without any request", async () => {
  const h = await harness();
  try {
    const service = h.service();
    const job = await submitted(h, service);
    await service.dispose();
    const path = join(h.root, "external", "jobs", `${job.id}.json`);
    const record = JSON.parse(await readFile(path, "utf8"));
    delete record.providerJobId;
    record.state = "submitting";
    await writeFile(path, JSON.stringify(record));
    const before = h.provider.requests.length;
    const restarted = h.service();
    const view = await restarted.view();
    assert.equal(view.jobs[0]?.state, "submission-unconfirmed");
    assert.equal(h.provider.requests.length, before);
    delete record.upload.providerFileId;
    record.state = "submitting";
    await writeFile(path, JSON.stringify(record));
    const again = h.service();
    assert.equal((await again.view()).jobs[0]?.state, "failed");
  } finally {
    await h.cleanup();
  }
});

test("cancellation: provider answer wins, including a cancel that loses the race to success", async () => {
  const h = await harness();
  try {
    const service = h.service();
    const job = await submitted(h, service);
    const cancelled = await service.cancel(job.id);
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.stopReason, "user-cancelled");
    assert.equal(h.provider.cancels, 1);
    await assert.rejects(service.cancel(job.id), /already ended/u);

    h.provider.status = "running";
    h.provider.cancelFlipsTo = "succeeded";
    const second = await submitted(h, service);
    const raced = await service.cancel(second.id);
    assert.equal(raced.state, "succeeded");
    assert.ok(raced.events.some((event) => /lost the race/u.test(event.message)));
    assert.equal(raced.stopReason, undefined);
    assert.equal(raced.artifact.kind, "provider-only");
  } finally {
    await h.cleanup();
  }
});

test("budget ceiling cancels once on provider-reported spend and records the figures", async () => {
  const h = await harness("provider-only", 10);
  try {
    const service = h.service();
    const job = await submitted(h, service, { budgetUSD: 5, epochs: 1 });
    h.provider.status = "running";
    h.provider.trainedTokens = 400_000; // $4.00
    const under = await service.refresh(job.id);
    assert.equal(under.state, "running");
    assert.equal(h.provider.cancels, 0);
    h.provider.trainedTokens = 600_000; // $6.00
    const stopped = await service.refresh(job.id);
    assert.equal(stopped.state, "cancelled");
    assert.equal(stopped.stopReason, "budget-exceeded");
    assert.equal(stopped.costSoFarUSD, 6);
    assert.equal(h.provider.cancels, 1);
    await service.refresh(job.id);
    assert.equal(h.provider.cancels, 1, "a terminal job is not cancelled again");
  } finally {
    await h.cleanup();
  }
});

test("provider billing refusal is a definite failure, not a retry", async () => {
  const h = await harness();
  try {
    h.provider.createStatus = 429;
    const service = h.service();
    const job = await submitted(h, service);
    assert.equal(job.state, "failed");
    assert.equal(job.stopReason, "provider-billing");
    assert.equal(h.provider.creates, 1);
  } finally {
    await h.cleanup();
  }
});

test("authentication expiry pauses the job without changing it; a new credential resumes polling", async () => {
  const h = await harness();
  try {
    const service = h.service();
    const job = await submitted(h, service);
    h.provider.authFails = true;
    const expired = await service.refresh(job.id);
    assert.equal(expired.state, "queued");
    assert.equal(expired.attention, "auth-expired");
    const requestsBefore = h.provider.requests.length;
    await service.pollOnce();
    assert.equal(h.provider.requests.length, requestsBefore, "polling stops while the credential is rejected");
    h.provider.authFails = false;
    await service.saveCredential(h.profileId, h.provider.secret);
    assert.equal((await service.view()).jobs[0]?.attention, undefined);
    h.provider.status = "running";
    await service.pollOnce();
    assert.equal((await service.view()).jobs[0]?.state, "running");
  } finally {
    await h.cleanup();
  }
});

test("a redirect is an error and the credential is never replayed", async () => {
  const h = await harness();
  try {
    h.provider.redirect = true;
    const service = h.service();
    const job = await submitted(h, service);
    assert.notEqual(job.state, "queued");
    assert.equal(h.provider.requests.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("export policy: a valid safetensors artifact is retained; corrupt, oversized and not-ready artifacts are refused", async () => {
  const h = await harness("download");
  try {
    const service = h.service();
    const job = await submitted(h, service);
    await assert.rejects(service.fetchArtifact(job.id), /only from a succeeded job/u);
    h.provider.status = "succeeded";
    await service.refresh(job.id);

    h.provider.artifact = Buffer.from("this is not safetensors at all");
    await assert.rejects(service.fetchArtifact(job.id), /not admitted/u);
    const rejected = (await service.view()).jobs[0]!;
    assert.equal(rejected.artifact.kind, "none");
    assert.deepEqual(await readdir(join(h.root, "external", "artifacts", job.id)), [], "no partial file remains");

    h.provider.artifact = Buffer.alloc(1_000_001, 1);
    await assert.rejects(service.fetchArtifact(job.id), /larger than/u);

    const good = safetensors({ "lora_a": [1, 2, 3], "lora_b": [4, 5] });
    h.provider.artifact = good;
    const retained = await service.fetchArtifact(job.id);
    assert.equal(retained.artifact.kind, "retained");
    if (retained.artifact.kind !== "retained") throw new Error("unreachable");
    assert.equal(retained.artifact.tensorCount, 2);
    assert.equal(retained.artifact.sha256, createHash("sha256").update(good).digest("hex"));
    assert.deepEqual(await readFile(retained.artifact.path), good);
    // The provider's URL expiring later does not remove the retained file.
    h.provider.artifact = Buffer.alloc(0);
    const again = await service.fetchArtifact(job.id);
    assert.equal(again.artifact.kind, "retained");
    assert.deepEqual(await readFile(retained.artifact.path), good);
  } finally {
    await h.cleanup();
  }
});

test("profiles: loopback http only, credential dropped when the host changes, active jobs block removal", async () => {
  const h = await harness();
  try {
    const service = h.service();
    await assert.rejects(
      service.saveProfile({ profile: { label: "x", baseURL: "http://example.com/v1", flavor: "openai-fine-tuning", pricePer1MTrainingTokensUSD: 1, artifact: { kind: "provider-only" } } }),
    );
    const job = await submitted(h, service);
    await assert.rejects(service.removeProfile(h.profileId), /not finished/u);
    await service.cancel(job.id);
    const moved = await service.saveProfile({
      id: h.profileId,
      profile: { label: "Moved", baseURL: "https://api.example.com/v1", flavor: "openai-fine-tuning", pricePer1MTrainingTokensUSD: 1, artifact: { kind: "provider-only" } },
    });
    assert.equal(moved.id, h.profileId);
    const view = await service.view();
    assert.equal(view.profiles[0]?.hasCredential, false, "a credential is not replayed to a different host");
    await service.removeProfile(h.profileId);
    const history = (await service.view()).jobs;
    assert.equal(history.length, 1, "job history survives profile removal");
    assert.equal(history[0]?.profileLabel, "Loopback provider");
  } finally {
    await h.cleanup();
  }
});

test("protocol validation and TrainingSupervisor routing", async () => {
  assert.equal(trainingRequestSchema.safeParse({ op: "listExternalTraining" }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ op: "listExternalTraining", extra: 1 }).success, false);
  assert.equal(
    trainingRequestSchema.safeParse({
      op: "submitExternalTrainingJob",
      reviewId: "c5f64113-7929-49f4-a99d-69c2817953df",
      uploadSHA256: "a".repeat(64),
      confirmHost: "api.example.com",
      approveUpload: false,
      baseModel: "m",
      epochs: 1,
      budgetUSD: 1,
    }).success,
    false,
    "approval must be literally true",
  );
  const h = await harness();
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-external-supervisor-"));
  const supervisor = createTrainingSupervisor({
    dataRoot,
    workerScript: "/unused/orvlet_train.py",
    converterScript: undefined,
    engineExecutable: null,
    env: {},
    logger: { info: () => undefined, warn: () => undefined },
    models: async () => [],
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 8 * 1024 ** 3,
    pythonCandidates: [],
    externalTrainingEncryption: encryption,
    externalTrainingFetch: fetch,
    externalTrainingPollIntervalMs: 3_600_000,
  });
  try {
    const empty = await supervisor.handle({ op: "listExternalTraining" }, 1);
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.externalTraining?.profiles, []);
    const saved = await supervisor.handle({
      op: "saveExternalTrainingProfile",
      profile: { label: "Loopback", baseURL: h.provider.baseURL, flavor: "openai-fine-tuning", pricePer1MTrainingTokensUSD: 1, artifact: { kind: "provider-only" } },
    }, 1);
    const profileId = saved.externalTraining!.profiles[0]!.profile.id;
    const credential = await supervisor.handle({ op: "saveExternalTrainingCredential", profileId, secret: h.provider.secret }, 1);
    assert.equal(credential.externalTraining?.profiles[0]?.hasCredential, true);
    assert.ok(!JSON.stringify(credential).includes(h.provider.secret), "the secret never appears in a result");
    assert.equal(h.provider.requests.length, 0, "saving a profile and credential never contacts the provider");
    const reviewed = await supervisor.handle({ op: "reviewExternalTrainingUpload", profileId, datasetPath: h.datasetPath }, 1);
    const review = reviewed.externalTraining!.reviews[0]!;
    const submitted = await supervisor.handle({
      op: "submitExternalTrainingJob",
      reviewId: review.id,
      uploadSHA256: review.sha256,
      confirmHost: review.host,
      approveUpload: true,
      baseModel: "base",
      epochs: 1,
      budgetUSD: 5,
    }, 1);
    assert.equal(submitted.externalTraining?.jobs[0]?.state, "queued");
    const cancelled = await supervisor.handle({ op: "cancelExternalTrainingJob", jobId: submitted.externalTraining!.jobs[0]!.id }, 1);
    assert.equal(cancelled.externalTraining?.jobs[0]?.state, "cancelled");
  } finally {
    await supervisor.dispose();
    await rm(dataRoot, { recursive: true, force: true });
    await h.cleanup();
  }
});

test("TrainingSupervisor routes admission and the Library lists the admitted adapter", async () => {
  const h = await harness("download");
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-external-admit-"));
  const supervisor = createTrainingSupervisor({
    dataRoot, workerScript: "/unused/orvlet_train.py", converterScript: undefined, engineExecutable: null, env: {},
    logger: { info: () => undefined, warn: () => undefined }, models: async () => [], modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}), totalMemoryBytes: 8 * 1024 ** 3, pythonCandidates: [],
    externalTrainingEncryption: encryption, externalTrainingFetch: fetch, externalTrainingPollIntervalMs: 3_600_000,
  });
  try {
    const saved = await supervisor.handle({
      op: "saveExternalTrainingProfile",
      profile: { label: "Loopback", baseURL: h.provider.baseURL, flavor: "openai-fine-tuning", pricePer1MTrainingTokensUSD: 1, artifact: { kind: "adapter-download", pathTemplate: "/export/{jobId}", maxBytes: 1_000_000 } },
    }, 1);
    const profileId = saved.externalTraining!.profiles[0]!.profile.id;
    await supervisor.handle({ op: "saveExternalTrainingCredential", profileId, secret: h.provider.secret }, 1);
    const review = (await supervisor.handle({ op: "reviewExternalTrainingUpload", profileId, datasetPath: h.datasetPath }, 1)).externalTraining!.reviews[0]!;
    const submitted = await supervisor.handle({ op: "submitExternalTrainingJob", reviewId: review.id, uploadSHA256: review.sha256, confirmHost: review.host, approveUpload: true, baseModel: "base", epochs: 1, budgetUSD: 5 }, 1);
    const jobId = submitted.externalTraining!.jobs[0]!.id;
    h.provider.status = "succeeded";
    h.provider.artifact = loraSafetensors(4);
    await supervisor.handle({ op: "refreshExternalTrainingJob", jobId }, 1);
    await supervisor.handle({ op: "fetchExternalTrainingArtifact", jobId }, 1);
    const admitted = await supervisor.handle({ op: "admitExternalTrainingArtifact", jobId, adapterId: "from-provider", name: "From provider", baseModel: "mlx-community/base", rank: 4, scale: 16, numLayers: -1, approveAdmission: true }, 1);
    assert.equal(admitted.ok, true);
    assert.equal(admitted.externalTraining?.jobs[0]?.admittedAdapterId, "from-provider");
    assert.deepEqual(admitted.state?.adapters.map((view) => view.record.id), ["from-provider"]);
    assert.equal(admitted.state?.adapters[0]?.record.baseModel, "mlx-community/base");
  } finally {
    await supervisor.dispose();
    await rm(dataRoot, { recursive: true, force: true });
    await h.cleanup();
  }
});

test("adapter-download path templates reject dot segments so the credential cannot reach other paths", async () => {
  const h = await harness();
  try {
    const service = h.service();
    for (const pathTemplate of ["/../x/{jobId}", "/a/./{jobId}", "/export/{jobId}/..", "/./{jobId}", "/a/../{jobId}"]) {
      await assert.rejects(
        service.saveProfile({ profile: { label: "dots", baseURL: "http://127.0.0.1:9/v1", flavor: "openai-fine-tuning", pricePer1MTrainingTokensUSD: 1, artifact: { kind: "adapter-download", pathTemplate, maxBytes: 1000 } } }),
        pathTemplate,
      );
    }
    await service.saveProfile({ profile: { label: "ok", baseURL: provider_url(h), flavor: "openai-fine-tuning", pricePer1MTrainingTokensUSD: 1, artifact: { kind: "adapter-download", pathTemplate: "/export/v1.2/{jobId}", maxBytes: 1000 } } });
  } finally {
    await h.cleanup();
  }
});

test("a provider job ID that is a dot segment or not a plain identifier is refused, so no request path is steered", async () => {
  for (const id of [".", "..", "../x", "a/b", "a b", "a%2e", "-leading", "x".repeat(257)]) {
    assert.throws(() => parseRemoteJob({ id, status: "running" }), /not a plain identifier/u, id);
  }
  assert.equal(parseRemoteJob({ id: "ftjob-abc_1.2:x", status: "running" }).id, "ftjob-abc_1.2:x");

  const h = await harness("download");
  try {
    h.provider.jobId = "..";
    const service = h.service();
    const job = await submitted(h, service);
    assert.equal(job.state, "submission-unconfirmed", "an unusable ID never becomes the job's identity");
    assert.equal(job.providerJobId, undefined);
    assert.equal(h.provider.creates, 1);
    assert.deepEqual(h.provider.requests.filter((request) => /\/\.\.(\/|$)/u.test(request.url)), [], "no request used the dot-segment ID");
  } finally {
    await h.cleanup();
  }
});

function loraSafetensors(rank: number, extra: Record<string, number[]> = {}): Buffer {
  const tensors: Array<[string, number[], number]> = [
    ["model.layers.0.self_attn.q_proj.lora_a", [4, rank], 4 * rank],
    ["model.layers.0.self_attn.q_proj.lora_b", [rank, 4], rank * 4],
  ];
  const header: Record<string, unknown> = {};
  let offset = 0;
  for (const [name, shape, count] of tensors) {
    header[name] = { dtype: "F32", shape, data_offsets: [offset, offset + count * 4] };
    offset += count * 4;
  }
  for (const [name, shape] of Object.entries(extra)) {
    const count = shape.reduce((a, b) => a * b, 1);
    header[name] = { dtype: "F32", shape, data_offsets: [offset, offset + count * 4] };
    offset += count * 4;
  }
  const headerBytes = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(headerBytes.length));
  return Buffer.concat([length, headerBytes, Buffer.alloc(offset, 1)]);
}

async function retainedJob(h: Harness, artifact: Buffer) {
  const adaptersRoot = join(h.root, "adapters");
  const service = new ExternalTrainingServiceRow1562({ root: join(h.root, "external"), encryption, fetch, pollIntervalMs: 3_600_000, adaptersRoot });
  const job = await submitted(h, service);
  h.provider.status = "succeeded";
  await service.refresh(job.id);
  h.provider.artifact = artifact;
  const retained = await service.fetchArtifact(job.id);
  const request = { jobId: job.id, adapterId: "provider-adapter", name: "Provider adapter", baseModel: "mlx-community/base-model-1", rank: 4, scale: 20, numLayers: 8, approveAdmission: true as const };
  return { service, adaptersRoot, retained, request, dispose: () => service.dispose() };
}

test("admission copies a retained, validated LoRA artifact into the adapter Library with a verified record", async () => {
  const h = await harness("download");
  try {
    const bytes = loraSafetensors(4);
    const { service, adaptersRoot, retained, request, dispose } = await retainedJob(h, bytes);
    try {
      const early = new ExternalTrainingServiceRow1562({ root: join(h.root, "external"), encryption, fetch, pollIntervalMs: 3_600_000 });
      await assert.rejects(early.admitArtifact(request), /adapter Library folder is not available/u);
      await early.dispose();

      const admitted = await service.admitArtifact(request);
      assert.equal(admitted.admittedAdapterId, "provider-adapter");
      assert.ok(admitted.events.some((event) => event.kind === "adapter-admitted"));
      const folder = join(adaptersRoot, "provider-adapter");
      assert.deepEqual((await readdir(folder)).sort(), [".orvlet-adapter.json", "adapter_config.json", "adapters.safetensors"]);
      assert.deepEqual(await readFile(join(folder, "adapters.safetensors")), bytes);
      assert.deepEqual(JSON.parse(await readFile(join(folder, "adapter_config.json"), "utf8")), { fine_tune_type: "lora", num_layers: 8, lora_parameters: { rank: 4, scale: 20, dropout: 0 } });
      const record = JSON.parse(await readFile(join(folder, ".orvlet-adapter.json"), "utf8"));
      if (retained.artifact.kind !== "retained") throw new Error("unreachable");
      assert.equal(record.format, "orvlet.adapter");
      assert.equal(record.id, "provider-adapter");
      assert.equal(record.baseModel, "mlx-community/base-model-1");
      assert.equal(record.adapterSHA256, retained.artifact.sha256);
      assert.equal(record.datasetSHA256, retained.upload.sha256);
      assert.equal(record.source, "external-provider");
      assert.equal(record.externalJobId, retained.id);
      assert.equal(record.hyperparameters.rank, 4);
      assert.deepEqual((await readdir(adaptersRoot)).filter((entry) => entry.startsWith(".admit-")), [], "no staging folder remains");

      // The Library's own listing reads the admitted folder like any trained adapter.
      const { listAdapters } = await import("../packages/desktop/src/main/training/trainingAdapters.ts");
      const listed = await listAdapters(adaptersRoot);
      assert.equal(listed.length, 1);
      assert.equal(listed[0]!.record.id, "provider-adapter");

      // Once admitted, a second admission (same or other ID) is refused, and the file is not copied twice.
      await assert.rejects(service.admitArtifact({ ...request, adapterId: "second-copy" }), /already admitted as "provider-adapter"/u);
      assert.deepEqual(await readdir(adaptersRoot), ["provider-adapter"]);
      // The admitted state survives a restart.
      await dispose();
      const restarted = new ExternalTrainingServiceRow1562({ root: join(h.root, "external"), encryption, fetch, pollIntervalMs: 3_600_000, adaptersRoot });
      assert.equal((await restarted.view()).jobs[0]!.admittedAdapterId, "provider-adapter");
      await restarted.dispose();
    } finally {
      await dispose();
    }
  } finally {
    await h.cleanup();
  }
});

test("admission refuses non-LoRA weights, a rank mismatch, an existing adapter and a tampered retained file", async () => {
  const cases: Array<{ label: string; artifact: Buffer; pattern: RegExp; mutate?: (request: { rank: number; adapterId: string }) => void }> = [
    { label: "not LoRA", artifact: safetensors({ weights: [1, 2, 3] }), pattern: /not a LoRA weight/u },
    { label: "missing partner", artifact: safetensors({ "a.lora_a": [1, 2] }), pattern: /missing its lora_a or lora_b partner/u },
    { label: "rank mismatch", artifact: loraSafetensors(8), pattern: /has rank 8 but rank 4 was declared/u },
    { label: "extra non-LoRA tensor", artifact: loraSafetensors(4, { "embed.weight": [2, 2] }), pattern: /not a LoRA weight/u },
  ];
  for (const entry of cases) {
    const h = await harness("download");
    try {
      const { service, adaptersRoot, request, dispose } = await retainedJob(h, entry.artifact);
      try {
        await assert.rejects(service.admitArtifact(request), entry.pattern, entry.label);
        assert.deepEqual(await readdir(adaptersRoot).catch(() => []), [], `${entry.label}: the Library is untouched`);
        const job = (await service.view()).jobs[0]!;
        assert.equal(job.admittedAdapterId, undefined);
        assert.ok(job.events.some((event) => event.kind === "admission-refused"), entry.label);
        assert.equal(job.artifact.kind, "retained", "a refused admission keeps the retained artifact");
      } finally {
        await dispose();
      }
    } finally {
      await h.cleanup();
    }
  }

  const h = await harness("download");
  try {
    const { service, adaptersRoot, retained, request, dispose } = await retainedJob(h, loraSafetensors(4));
    try {
      await mkdir(join(adaptersRoot, "provider-adapter"), { recursive: true });
      await assert.rejects(service.admitArtifact(request), /already exists in the Library/u);
      await rm(join(adaptersRoot, "provider-adapter"), { recursive: true });
      if (retained.artifact.kind !== "retained") throw new Error("unreachable");
      await writeFile(retained.artifact.path, Buffer.concat([loraSafetensors(4).subarray(0, -1), Buffer.from([9])]));
      await assert.rejects(service.admitArtifact(request), /no longer matches its recorded SHA-256/u);
      assert.deepEqual(await readdir(adaptersRoot), []);
    } finally {
      await dispose();
    }
  } finally {
    await h.cleanup();
  }
});

test("admission is a validated protocol request routed by the supervisor", () => {
  const base = { op: "admitExternalTrainingArtifact", jobId: "11111111-1111-4111-8111-111111111111", adapterId: "ok-1", name: "A", baseModel: "m", rank: 8, scale: 20, numLayers: 16, approveAdmission: true };
  assert.ok(trainingRequestSchema.safeParse(base).success);
  for (const bad of [{ approveAdmission: false }, { adapterId: "../x" }, { adapterId: "Upper" }, { rank: 0 }, { numLayers: 0 }, { extra: 1 }]) {
    assert.equal(trainingRequestSchema.safeParse({ ...base, ...bad }).success, false, JSON.stringify(bad));
  }
});

function provider_url(h: Harness): string {
  return h.provider.baseURL;
}
