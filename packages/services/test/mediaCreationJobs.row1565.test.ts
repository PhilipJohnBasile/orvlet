// Run with: pnpm exec tsx --test packages/services/test/mediaCreationJobs.row1565.test.ts
// specs/media-creation-jobs.md: local and external routes against a real loopback HTTP provider,
// consent refusals, cancellation, restart recovery, duplicate submission and expired result URLs.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createHttpJobRoute } from "../src/media-creation/httpJobRoute.js";
import { createMediaCreationService } from "../src/media-creation/mediaCreationService.js";
import { createMediaJobStore } from "../src/media-creation/mediaJobStore.js";
import { createEngineImageRoute } from "../src/media-creation/engineImageRoute.js";
import type { ArtifactSink, LocalMediaRoute, MediaCreationRequest } from "../src/media-creation/mediaCreationTypes.js";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

interface ProviderState {
  submissions: number;
  cancels: number;
  jobs: Map<string, { polls: number; canceled: boolean; body: Record<string, unknown> }>;
  resultExpired: boolean;
  mode: "complete-after-2" | "never-completes" | "complete-no-result" | "reject" | "cancel-pending";
  authHeaders: string[];
  resultAuthHeaders: (string | undefined)[];
}

async function startProvider(state: ProviderState): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname.startsWith("/results/")) {
      state.resultAuthHeaders.push(req.headers.authorization);
      if (state.resultExpired) {
        res.writeHead(410);
        res.end("gone");
        return;
      }
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from(PNG));
      return;
    }
    state.authHeaders.push(String(req.headers.authorization));
    if (req.method === "POST" && url.pathname === "/v1/jobs") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (state.mode === "reject") return json(422, { error: "bad prompt" });
      state.submissions += 1;
      const id = `prov-${state.submissions}`;
      state.jobs.set(id, { polls: 0, canceled: false, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      return json(200, { id });
    }
    const match = /^\/v1\/jobs\/([^/]+)$/u.exec(url.pathname);
    const job = match ? state.jobs.get(match[1] as string) : undefined;
    if (!job) return json(404, { error: "unknown" });
    if (req.method === "DELETE") {
      state.cancels += 1;
      if (state.mode === "cancel-pending") return json(202, { status: "running" });
      job.canceled = true;
      return json(200, { status: "canceled" });
    }
    job.polls += 1;
    if (job.canceled) return json(200, { status: "canceled" });
    if (state.mode === "never-completes") return json(200, { status: "running" });
    if (job.polls < 2) return json(200, { status: job.polls === 1 ? "queued" : "running" });
    if (state.mode === "complete-no-result") return json(200, { status: "succeeded", resultUrls: [] });
    return json(200, { status: "succeeded", resultUrls: [`${origin}/results/${match?.[1]}.png`] });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

function fsSink(): ArtifactSink {
  return {
    async write(target, relativePath, bytes) {
      const full = join(target.workspacePath, relativePath);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, bytes);
    },
  };
}

async function setup(mode: ProviderState["mode"] = "complete-after-2") {
  const state: ProviderState = { submissions: 0, cancels: 0, jobs: new Map(), resultExpired: false, mode, authHeaders: [], resultAuthHeaders: [] };
  const provider = await startProvider(state);
  const root = await mkdtemp(join(tmpdir(), "orvlet-media-1565-"));
  const workspace = join(root, "ws");
  await mkdir(workspace, { recursive: true });
  const external = createHttpJobRoute({
    baseUrl: provider.url,
    credential: async () => "test-token-not-secret",
    capabilities: {
      routeId: "ext:fixture-video", kind: "external", provider: "Fixture Provider", model: "fixture-video-1", revision: "r1",
      modalities: { video: { maxDurationSeconds: 8, maxCount: 1, acceptsInputAssets: true }, image: { maxCount: 2, acceptsInputAssets: false } },
      uploadsInputAssets: true, costUnit: "credit", estimatedCostPerRequest: 5,
    },
  });
  let engineCalls = 0;
  let engineGate: (() => void) | undefined;
  const local: LocalMediaRoute = {
    capabilities: { routeId: "local:fixture", kind: "local", provider: "This Mac", model: "local-image", modalities: { image: { maxCount: 2, acceptsInputAssets: false } } },
    async run({ signal }) {
      engineCalls += 1;
      await new Promise<void>((resolve, reject) => {
        engineGate = resolve;
        signal.addEventListener("abort", () => reject(new Error("aborted")));
        if (state.mode !== "never-completes") resolve();
      });
      return [{ bytes: PNG, mime: "image/png", fileName: "out.png" }];
    },
  };
  let n = 0;
  const make = () =>
    createMediaCreationService({
      routes: [local, external],
      store: createMediaJobStore({ rootDir: () => join(root, "jobs") }),
      sink: fsSink(),
      newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
      sleep: async () => undefined,
    });
  const base: MediaCreationRequest = { workspacePath: workspace, routeId: "ext:fixture-video", modality: "video", prompt: "a calm harbor", durationSeconds: 4 };
  const consent = { routeId: "ext:fixture-video", uploadScope: ["prompt" as const], maxCost: 10 };
  return { state, provider, root, workspace, make, base, consent, engineCalls: () => engineCalls, release: () => engineGate?.() };
}

async function done(ctx: Awaited<ReturnType<typeof setup>>) {
  ctx.provider.server.close();
  await rm(ctx.root, { recursive: true, force: true });
}

test("external route: submit, poll, import retains artifact with provenance and survives URL expiry", async () => {
  const ctx = await setup();
  const svc = ctx.make();
  const result = await svc.submit({ ...ctx.base, consent: ctx.consent, settings: { aspect: "16:9" } });
  assert.ok(result.ok);
  assert.equal(result.job.state, "queued");
  assert.equal(result.job.providerJobId, "prov-1");
  const settled = await svc.pollUntilSettled(result.job.jobId, { intervalMs: 1, timeoutMs: 60000 });
  assert.equal(settled?.state, "succeeded");
  const artifact = settled?.artifacts[0];
  assert.ok(artifact);
  assert.deepEqual(new Uint8Array(await readFile(join(ctx.workspace, artifact.path))), PNG);
  const provenance = JSON.parse(await readFile(join(ctx.workspace, artifact.provenancePath), "utf8"));
  assert.equal(provenance.provider, "Fixture Provider");
  assert.equal(provenance.providerJobId, "prov-1");
  assert.deepEqual(provenance.settings, { aspect: "16:9" });
  assert.equal(provenance.consent.maxCost, 10);
  assert.equal(provenance.workspaceIdentity, ctx.workspace);
  // The provider URL expires afterwards; the retained artifact and job are unaffected.
  ctx.state.resultExpired = true;
  const again = await svc.refresh(result.job.jobId);
  assert.equal(again?.state, "succeeded");
  assert.ok((await stat(join(ctx.workspace, artifact.path))).isFile());
  assert.ok(ctx.state.authHeaders.every((h) => h === "Bearer test-token-not-secret"));
  assert.ok(ctx.state.resultAuthHeaders.every((h) => h === undefined), "no credential sent to the result URL");
  await done(ctx);
});

test("refusals: no silent upload, unsupported modality, duration, scope, budget, route mismatch", async () => {
  const ctx = await setup();
  const svc = ctx.make();
  const code = async (r: Partial<MediaCreationRequest>) => {
    const out = await svc.submit({ ...ctx.base, ...r });
    return out.ok ? "ok" : out.code;
  };
  assert.equal(await code({}), "consent-required");
  assert.equal(await code({ consent: ctx.consent, modality: "music" }), "unsupported-modality");
  assert.equal(await code({ consent: ctx.consent, durationSeconds: 30 }), "unsupported-duration");
  assert.equal(await code({ consent: { ...ctx.consent, routeId: "other" } }), "consent-route-mismatch");
  assert.equal(await code({ consent: ctx.consent, inputAssets: [{ name: "a.png", bytes: PNG }] }), "upload-scope-mismatch");
  assert.equal(await code({ consent: { ...ctx.consent, maxCost: 1 } }), "budget-exceeded");
  assert.equal(await code({ consent: ctx.consent, routeId: "nope" }), "unknown-route");
  assert.equal(await code({ consent: ctx.consent, prompt: "  " }), "empty-prompt");
  assert.equal(ctx.state.submissions, 0, "no refusal reached the provider");
  assert.equal(svc.list(ctx.base).length, 0);
  // Input assets leave only with an explicit scope.
  const ok = await svc.submit({ ...ctx.base, inputAssets: [{ name: "a.png", bytes: PNG }], consent: { ...ctx.consent, uploadScope: ["prompt", "inputAssets"] } });
  assert.ok(ok.ok);
  assert.equal(ctx.state.jobs.get("prov-1")?.body.inputAssets !== undefined, true);
  await done(ctx);
});

test("local route failure never falls back to the external provider", async () => {
  const ctx = await setup();
  const failing: LocalMediaRoute = {
    capabilities: { routeId: "local:bad", kind: "local", provider: "This Mac", model: "m", modalities: { image: { maxCount: 1, acceptsInputAssets: false } } },
    async run() { throw new Error("model not installed"); },
  };
  const svc = createMediaCreationService({ routes: [failing], store: createMediaJobStore({ rootDir: () => join(ctx.root, "jobs2") }), sink: fsSink() });
  const r = await svc.submit({ workspacePath: ctx.workspace, routeId: "local:bad", modality: "image", prompt: "x" });
  assert.ok(r.ok);
  await svc.whenSettled(r.job.jobId);
  assert.equal(svc.get(r.job.jobId)?.state, "failed");
  assert.equal(svc.get(r.job.jobId)?.failureCode, "route-error");
  assert.equal(ctx.state.submissions, 0);
  await done(ctx);
});

test("local route: artifact retained; engine adapter maps settings", async () => {
  const ctx = await setup();
  let seen: Record<string, unknown> = {};
  const engine = createEngineImageRoute({
    model: "flux-test",
    media: {
      async generateImage(req) {
        seen = { size: req.size, steps: req.steps, seed: req.seed, count: req.count };
        return { model: "flux-test", images: [{ seed: 7, png: PNG }], width: 64, height: 64, steps: 4, seconds: 0.1 };
      },
    },
  });
  const svc = createMediaCreationService({ routes: [engine], store: createMediaJobStore({ rootDir: () => join(ctx.root, "jobs3") }), sink: fsSink() });
  const r = await svc.submit({ workspacePath: ctx.workspace, routeId: "local:orvlet-engine-image", modality: "image", prompt: "a fox", settings: { size: "64x64", steps: 4, seed: 7 } });
  assert.ok(r.ok);
  await svc.whenSettled(r.job.jobId);
  const job = svc.get(r.job.jobId);
  assert.equal(job?.state, "succeeded");
  assert.deepEqual(seen, { size: "64x64", steps: 4, seed: 7, count: 1 });
  assert.match(job?.artifacts[0]?.path ?? "", /image-1-seed-7\.png$/u);
  await done(ctx);
});

test("cancel: external confirmed, external unconfirmed stays canceling, local aborts", async () => {
  const ctx = await setup();
  const svc = ctx.make();
  const a = await svc.submit({ ...ctx.base, consent: ctx.consent });
  assert.ok(a.ok);
  const canceled = await svc.cancel(a.job.jobId);
  assert.equal(canceled?.state, "canceled");
  assert.equal(ctx.state.cancels, 1);
  assert.equal((await svc.refresh(a.job.jobId))?.state, "canceled");
  ctx.state.mode = "cancel-pending";
  const b = await svc.submit({ ...ctx.base, consent: ctx.consent });
  assert.ok(b.ok);
  const pending = await svc.cancel(b.job.jobId);
  assert.equal(pending?.state, "canceling");
  assert.match(pending?.message ?? "", /not confirmed/u);
  ctx.state.mode = "never-completes";
  const c = await svc.submit({ ...ctx.base, routeId: "local:fixture", modality: "image", durationSeconds: undefined });
  assert.ok(c.ok);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(svc.get(c.job.jobId)?.state, "running");
  const stopped = await svc.cancel(c.job.jobId);
  assert.equal(stopped?.state, "canceled");
  assert.equal(stopped?.artifacts.length, 0);
  await done(ctx);
});

test("restart: provider job survives, unknown submissions are not resubmitted, local runs are interrupted", async () => {
  const ctx = await setup();
  const first = ctx.make();
  const ext = await first.submit({ ...ctx.base, consent: ctx.consent, idempotencyKey: "k1" });
  assert.ok(ext.ok);
  ctx.state.mode = "never-completes";
  const loc = await first.submit({ ...ctx.base, routeId: "local:fixture", modality: "image", durationSeconds: undefined });
  assert.ok(loc.ok);
  await new Promise((r) => setTimeout(r, 20));
  // Fabricate a crash during "submitting" by writing a stored job file.
  const store = createMediaJobStore({ rootDir: () => join(ctx.root, "jobs") });
  const stuck = { ...ext.job, jobId: "00000000-0000-4000-8000-0000000000aa", state: "submitting" as const, providerJobId: undefined, idempotencyKey: undefined };
  await store.write(stuck as never);
  const second = ctx.make();
  await second.recover();
  assert.equal(second.get(ext.job.jobId)?.state, "queued");
  assert.equal(second.get(ext.job.jobId)?.providerJobId, "prov-1");
  assert.equal(second.get(loc.job.jobId)?.state, "interrupted");
  assert.equal(second.get(stuck.jobId)?.state, "submission-unknown");
  assert.equal(ctx.state.submissions, 1, "recovery made no provider call");
  ctx.state.mode = "complete-after-2";
  const done2 = await second.pollUntilSettled(ext.job.jobId, { intervalMs: 1, timeoutMs: 60000 });
  assert.equal(done2?.state, "succeeded");
  // A repeated submit with the same key is a duplicate, not a second provider job.
  const dup = await second.submit({ ...ctx.base, consent: ctx.consent, idempotencyKey: "k1" });
  assert.ok(dup.ok && dup.duplicate);
  assert.equal(dup.job.jobId, ext.job.jobId);
  assert.equal(ctx.state.submissions, 1);
  await done(ctx);
});

test("expired URL, empty result, rejection, timeout and workspace identity", async () => {
  const ctx = await setup();
  const svc = ctx.make();
  const expired = await svc.submit({ ...ctx.base, consent: ctx.consent });
  assert.ok(expired.ok);
  ctx.state.resultExpired = true;
  const r1 = await svc.pollUntilSettled(expired.job.jobId, { intervalMs: 1, timeoutMs: 60000 });
  assert.equal(r1?.state, "failed");
  assert.equal(r1?.failureCode, "result-expired");
  assert.equal(r1?.artifacts.length, 0);
  assert.equal(r1?.providerJobId, "prov-1");
  ctx.state.resultExpired = false;

  ctx.state.mode = "complete-no-result";
  const empty = await svc.submit({ ...ctx.base, consent: ctx.consent });
  assert.ok(empty.ok);
  assert.equal((await svc.pollUntilSettled(empty.job.jobId, { intervalMs: 1, timeoutMs: 60000 }))?.failureCode, "result-unavailable");

  ctx.state.mode = "reject";
  const rejected = await svc.submit({ ...ctx.base, consent: ctx.consent });
  assert.ok(rejected.ok);
  assert.equal(rejected.job.state, "failed");
  assert.equal(ctx.state.submissions, 2, "a rejection is not retried");

  ctx.state.mode = "never-completes";
  const slow = await svc.submit({ ...ctx.base, consent: ctx.consent });
  assert.ok(slow.ok);
  const timedOut = await svc.pollUntilSettled(slow.job.jobId, { intervalMs: 1, timeoutMs: 5 });
  assert.equal(timedOut?.state, "timed-out");
  assert.equal(timedOut?.providerJobId, "prov-3");
  // timed-out jobs remain refreshable and cancelable.
  assert.equal((await svc.cancel(slow.job.jobId))?.state, "canceled");

  // Remote workspaces with the same path stay separate.
  const other = await svc.submit({ ...ctx.base, workspaceIdentity: "ssh://host-b/ws", routeId: "local:fixture", modality: "image", durationSeconds: undefined });
  assert.ok(other.ok);
  assert.equal(other.job.workspaceIdentity, "ssh://host-b/ws");
  assert.equal(svc.list({ workspacePath: ctx.workspace, workspaceIdentity: "ssh://host-b/ws" }).length, 1);
  assert.ok(svc.list(ctx.base).every((j) => j.workspaceIdentity === ctx.workspace));
  const stored = await readdir(join(ctx.root, "jobs"));
  assert.ok(stored.every((n) => n.endsWith(".json")));
  await done(ctx);
});
