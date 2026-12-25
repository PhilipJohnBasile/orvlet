import assert from "node:assert/strict";
import test from "node:test";
import { managedEngineRecipe, managedEngineIdSchema } from "../packages/shared/src/managed-engine-installs.ts";
import { planManagedEngineSteps, managedEngineStartArguments } from "../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";
import { waitForManagedEngineReady } from "../packages/desktop/src/main/managedEngines/managedEngineStatusView.ts";
import { checkOfficialEngineRelease, revalidateOfficialEngineRelease } from "../packages/desktop/src/main/managedEngines/managedEngineUpdates.ts";

const recipe = managedEngineRecipe("mlx-lm");
test("MLX LM uses a private copied interpreter and immutable official distribution", () => {
  assert.equal(managedEngineIdSchema.parse("mlx-lm"), "mlx-lm");
  for (const revision of recipe.revisions) {
    const steps = planManagedEngineSteps(recipe, revision, "/private/build", { python3: "/existing/python3.12" });
    assert.ok(steps.some(s => s.argv.includes(`${revision.artifact!.url}#sha256=${revision.artifact!.sha256}`)));
    assert.ok(steps.some(s => s.argv.includes("--copies")));
    assert.ok(steps.some(s => s.check === "head-equals-pin"));
    assert.ok(steps.some(s => s.check === "mlxlm-version"));
  }
  assert.throws(() => planManagedEngineSteps(recipe, { ...recipe.revisions[0]!, artifact: undefined }, "/private/build", {}), /official universal wheel/u);
  const args = managedEngineStartArguments(recipe, "/private/build", { modelPath: "/library/local", host: "127.0.0.1", port: 8028 });
  assert.ok(args.includes("mlx_lm.server") && args.includes("/library/local") && args.includes("-I"));
  assert.ok(!args.includes("--trust-remote-code") && !args.includes("--draft-model"));
});

test("MLX LM readiness refuses foreign listener, wrong model and unhealthy generation thread", async () => {
  const owned = { pid: 9876, exit: undefined, exited: new Promise(() => {}) } as never;
  const run = (model = "/library/local", status = "ok", owns = true) => waitForManagedEngineReady({ recipe, owned, origin: "http://127.0.0.1:8028", expectedVersion: "0.32.2", expectedModelPath: "/library/local", ownsListener: async () => owns,
    fetchImpl: async url => new Response(JSON.stringify(String(url).endsWith("/health") ? { status } : String(url).endsWith("/v1/completions") ? { model, choices: [{ text: "", finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 0 } } : { data: [{ id: model }] })), timeoutMs: 20, pollIntervalMs: 1, quitting: () => false, within: async () => {} });
  await assert.rejects(run("/foreign"), /owned loopback/u);
  await assert.rejects(run("/library/local", "unavailable"), /owned loopback/u);
  await assert.rejects(run("/library/local", "ok", false), /owned loopback/u);
  await run();
});

test("MLX LM dynamically resolves official package/source and confirmation fences a changed wheel", async () => {
  const pin = recipe.revisions[1]!; let changed = false;
  const release = { id: 123, tag_name: pin.tag, draft: false, prerelease: false, html_url: `https://github.com/ml-explore/mlx-lm/releases/tag/${pin.tag}`, published_at: "2026-10-16T02:49:02Z", assets: [] };
  const fetchImpl: typeof fetch = async input => new Response(JSON.stringify(String(input).includes("pypi.org") ? { info: { name: "mlx-lm" }, releases: { "0.32.2": [{ url: pin.artifact!.url, filename: "mlx_lm-0.32.2-py3-none-any.whl", yanked: false, upload_time_iso_8601: release.published_at, digests: { sha256: changed ? "a".repeat(64) : pin.artifact!.sha256 } }] } } : String(input).includes("/commits/") ? { sha: pin.commit } : release));
  const result = await checkOfficialEngineRelease("mlx-lm", recipe, fetchImpl);
  assert.equal(result.resolvedRevision?.commit, pin.commit); assert.deepEqual(result.resolvedRevision?.artifact, pin.artifact);
  await revalidateOfficialEngineRelease(recipe, result.resolvedRevision!, fetchImpl, new AbortController().signal);
  changed = true;
  await assert.rejects(revalidateOfficialEngineRelease(recipe, result.resolvedRevision!, fetchImpl, new AbortController().signal), /identity or checksum changed/u);
});

test("MLX LM production manager preserves pointers through finalization/update faults and bounded removal", async t => {
  const { omlxFixture } = await import("./fixtures/managed-omlx-fixture.row3249.ts");
  const { writeFile, readFile, rm, readdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const f = await omlxFixture(); t.after(() => rm(f.directory, { recursive: true, force: true }));
  // Scripted distribution/interpreter only; this test does not qualify official packages or inference.
  const fixtureRecipe = { ...recipe, revisions: f.recipe.revisions.map((pin, index) => ({ ...pin, artifact: recipe.revisions[index]!.artifact })) };
  let fault = true;
  const manager = f.manager({ recipes: [fixtureRecipe], removeIncompleteMarker: async path => { if (fault) throw new Error("MLX LM finalization marker fault"); await rm(path); } });
  t.after(() => manager.dispose()); await manager.start(); const req = { engine: "mlx-lm" };
  await assert.rejects(manager.install({ ...req, revision: fixtureRecipe.revisions[0]!.commit }), /marker|finalization/u);
  fault = false; await writeFile(join(f.tools, "fail"), "dependency failure");
  await assert.rejects(manager.install({ ...req, revision: fixtureRecipe.revisions[1]!.commit }), /failed/u);
  assert.equal((await manager.status()).engines[0]!.current?.revision, fixtureRecipe.revisions[0]!.commit);
  await rm(join(f.tools, "fail")); await manager.install({ ...req, revision: fixtureRecipe.revisions[1]!.commit });
  const path = join(f.root, "mlx-lm", "install.json"); const before = JSON.parse(await readFile(path, "utf8"));
  const executable = before.previous.executablePath; const bytes = await readFile(executable); await writeFile(executable, Buffer.concat([bytes, Buffer.from("changed")]));
  await assert.rejects(manager.rollback(req), /changed|hash|unrecognized/u);
  await writeFile(executable, bytes); await manager.rollback(req);
  const record = JSON.parse(await readFile(path, "utf8"));
  const unknown = join(record.previous.installPath, "user-data"); await writeFile(unknown, "preserve");
  await assert.rejects(manager.remove(req), /unrecognized|unknown/u); assert.equal(await readFile(unknown, "utf8"), "preserve"); await rm(unknown);
  await writeFile(path, JSON.stringify({ ...record, removalPending: true })); await rm(record.current.executablePath);
  await assert.rejects(manager.startEngine(req), /incomplete removal/u); await manager.remove(req);
  assert.equal((await manager.status()).engines[0]!.current, undefined);
  assert.equal((await readdir(join(f.root, "mlx-lm", "licenses"))).length, 2);
});

test("MLX LM malformed official metadata publishes an error result", async () => {
  const result = await checkOfficialEngineRelease("mlx-lm", recipe, async () => new Response("{}"));
  assert.equal(result.state, "error");
});


test("MLX LM waits for completed loading and never retries a failed inference probe", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let probeCount = 0; let settled = false; let fail = false;
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/health")) return Response.json({ status: "ok" });
    if (String(url).endsWith("/v1/models")) return Response.json({ data: [{ id: "/library/local" }] });
    probeCount++; assert.equal(init?.method, "POST");
    assert.equal(JSON.parse(String(init?.body)).model, "/library/local");
    await pending;
    return fail ? new Response("loading failed", { status: 500 }) : Response.json({ model: "/library/local", choices: [{ text: "", finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 0 } });
  };
  const run = () => waitForManagedEngineReady({ recipe, owned: { pid: 9876, exited: new Promise(() => {}) } as never,
    origin: "http://127.0.0.1:8028", expectedModelPath: "/library/local", ownsListener: async () => true,
    fetchImpl, timeoutMs: 1000, pollIntervalMs: 1, quitting: () => false, within: async () => {} });
  const readiness = run().then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(settled, false, "health/listing must not publish Running while loading");
  assert.equal(probeCount, 1); release(); await readiness;
  fail = true; probeCount = 0;
  await assert.rejects(run(), /completion|loading/u);
  assert.equal(probeCount, 1, "a failed inference probe must not be retried");
});

test("MLX LM aborts pending loading on quit and refuses lost listener ownership", async () => {
  let quitting = false; let listener = true; let pending = true;
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/health")) return Response.json({ status: "ok" });
    if (String(url).endsWith("/v1/models")) return Response.json({ data: [{ id: "/library/local" }] });
    if (pending) return new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
      quitting = true;
    });
    listener = false;
    return Response.json({ model: "/library/local", choices: [{ text: "x" }], usage: { prompt_tokens: 2, completion_tokens: 1 } });
  };
  const run = () => waitForManagedEngineReady({ recipe, owned: { pid: 9876, exited: new Promise(() => {}) } as never,
    origin: "http://127.0.0.1:8028", expectedModelPath: "/library/local", ownsListener: async () => listener,
    fetchImpl, timeoutMs: 1000, pollIntervalMs: 1, quitting: () => quitting, within: async () => {} });
  await assert.rejects(run(), /interrupted|deadline/u);
  quitting = false; pending = false;
  await assert.rejects(run(), /owned listener/u);
});
