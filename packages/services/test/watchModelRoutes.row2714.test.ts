// Run with: pnpm exec tsx --test packages/services/test/watchModelRoutes.row2714.test.ts
// Row 2714 (specs/model-watch-oct-2026.md, "Native routes"): a watch model with a native engine route becomes a Create route
// once its folder is in the model library; the route runs the bundled engine and says why when it cannot.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { watchModel, watchModelEntry, watchModelRouteId } from "@orvlet/shared";
import { addWatchModelRoutes } from "../src/media-creation/watchModelRoutes.js";
import type { ResolvedRoute } from "../src/media-creation/toolMediaRoutes.js";

const OCR_FOLDER = { id: "baidu--Unlimited-OCR-2", name: "baidu--Unlimited-OCR-2", path: "/models/baidu--Unlimited-OCR-2" };

test("the watch model names its native route and finds its folder", () => {
  const ocr = watchModel("unlimited-ocr-2")!;
  assert.equal(ocr.engineRoute?.command, "ocr");
  assert.equal(ocr.engineRoute?.modality, "document");
  assert.match(watchModelRouteId(ocr), /^[a-z0-9][a-z0-9-]{0,39}$/u);
  assert.equal(watchModelEntry(ocr, [{ id: "other" }, OCR_FOLDER])?.path, OCR_FOLDER.path);
  assert.equal(watchModelEntry(ocr, [{ id: "mlx-community--Unlimited-OCR-mxfp8" }]), undefined);
  assert.doesNotMatch(ocr.engineSupport, /no loader/u);
});

test("no route without the folder; an available route with the folder and the engine", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-watch-routes-"));
  try {
    const engine = join(directory, "orvlet-engine");
    await writeFile(engine, "#!/bin/sh\nexit 0\n");
    await chmod(engine, 0o755);
    const none: ResolvedRoute[] = [];
    await addWatchModelRoutes(none, { models: async () => [{ id: "qwen", path: "/models/qwen" }], engineBinary: () => engine });
    assert.equal(none.length, 0);

    const entries: ResolvedRoute[] = [];
    await addWatchModelRoutes(entries, { models: async () => [OCR_FOLDER], engineBinary: () => engine });
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.equal(entry!.available, true);
    assert.equal(entry!.route.capabilities.routeId, "local:tool:watch-unlimited-ocr-2");
    assert.equal(entry!.route.capabilities.kind, "local");
    assert.equal(entry!.route.capabilities.model, "baidu/Unlimited-OCR-2");
    assert.equal(entry!.route.capabilities.license, "MIT");
    assert.match(entry!.route.capabilities.provider, /Document parser: Unlimited-OCR-2 \(native engine\)/u);
    assert.ok(entry!.route.capabilities.modalities.document, "the route makes documents");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("without the engine executable the route is listed as unavailable with the reason", async () => {
  const missing: ResolvedRoute[] = [];
  await addWatchModelRoutes(missing, { models: async () => [OCR_FOLDER], engineBinary: () => undefined });
  assert.equal(missing[0]!.available, false);
  assert.match(missing[0]!.reason ?? "", /Orvlet Engine executable is not available/u);
  const gone: ResolvedRoute[] = [];
  await addWatchModelRoutes(gone, { models: async () => [OCR_FOLDER], engineBinary: () => "/nonexistent/orvlet-engine" });
  assert.equal(gone[0]!.available, false);
  assert.match(gone[0]!.reason ?? "", /does not exist on this Mac/u);
});

test("a model library that cannot be read adds nothing and warns", async () => {
  const entries: ResolvedRoute[] = [];
  const warnings: string[] = [];
  await addWatchModelRoutes(entries, { models: async () => { throw new Error("engine stopped"); }, engineBinary: () => "/x" }, (message) => warnings.push(message));
  assert.equal(entries.length, 0);
  assert.match(warnings[0] ?? "", /engine stopped/u);
});
