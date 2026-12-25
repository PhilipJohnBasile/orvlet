// Run with: pnpm exec tsx --test packages/shared/test/document-parser-models.row2634.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { DOCUMENT_PARSER_CATALOG, documentParserRouteId, listDocumentParsers } from "../src/document-parser-models.js";

test("catalog lists OXR and Nemotron Parse, not installed without models", () => {
  const rows = listDocumentParsers([]);
  assert.deepEqual(rows.map((r) => r.entry.id), ["oxr-1-0", "nemotron-3-5-parse"]);
  assert.ok(rows.every((r) => r.state === "not-installed"));
});

test("a model with the catalog repository (any case) installs the parser", () => {
  const rows = listDocumentParsers([
    { id: "a", name: "a", path: "/models/a", repository: "BXESPINOZAR/oxr-1.0-mlx-8bit" },
    { id: "b", name: "b", path: "/models/b", repository: "someone/else" },
  ]);
  assert.equal(rows[0]!.state, "installed");
  assert.equal(rows[0]!.model?.path, "/models/a");
  assert.equal(rows[1]!.state, "not-installed");
});

test("route ids are stable and valid", () => {
  for (const entry of DOCUMENT_PARSER_CATALOG) assert.match(documentParserRouteId(entry), /^[a-z0-9][a-z0-9-]{0,39}$/u);
});

test("documentParsing capability: missing packages, too-old mlx-vlm and ready", async () => {
  const { assessPythonProbe, addonPackages, DOCUMENT_PARSER_ADDON_PACKAGES } = await import("../src/train-and-export/addon.js");
  const probe = (packages: Record<string, string | null>) => ({ event: "probe" as const, protocol: 1 as const, python: "3.14.6", executable: "/x/python3", prefix: "/x", virtualEnvironment: false, machine: "arm64", packages });
  assert.equal(assessPythonProbe(probe({ mlx: "0.32.4", "mlx-vlm": null, transformers: "5.22.1" })).documentParsing?.ok, false);
  const old = assessPythonProbe(probe({ mlx: "0.32.4", "mlx-vlm": "0.6.13", transformers: "5.22.1" })).documentParsing;
  assert.equal(old?.ok, false);
  assert.match(old?.reason ?? "", /0\.6\.13 is too old.*0\.7\.12/u);
  assert.equal(assessPythonProbe(probe({ mlx: "0.32.4", "mlx-vlm": "0.7.12", transformers: "5.22.1" })).documentParsing?.ok, true);
  const names = addonPackages(false, false, true).map((item) => item.name);
  assert.equal(new Set(names).size, names.length, "no package is pinned twice");
  assert.ok(names.includes("mlx-vlm") && DOCUMENT_PARSER_ADDON_PACKAGES.find((item) => item.name === "mlx-vlm")?.version === "0.7.12");
  assert.ok(!addonPackages(false, false, false).some((item) => item.name === "mlx-vlm"));
});

test("speech models: catalog, folder-name match, capability and pinned set", async () => {
  const { SPEECH_MODEL_CATALOG, listSpeechModels } = await import("../src/document-parser-models.js");
  const { addonPackages, addonRequirementArguments, assessPythonProbe } = await import("../src/train-and-export/addon.js");
  const gated = SPEECH_MODEL_CATALOG.filter((entry) => entry.gated);
  assert.deepEqual(gated.map((entry) => entry.repository).sort(), ["canopylabs/orpheus-3b-0.1-ft", "sesame/csm-1b"], "gated models are listed from their official repositories only");
  assert.ok(gated.every((entry) => entry.gated?.licenseUrl.startsWith("https://huggingface.co/")));
  const rows = listSpeechModels([{ id: "mlx-community--Kokoro-82M-bf16", name: "mlx-community--Kokoro-82M-bf16", path: "/models/mlx-community--Kokoro-82M-bf16" }]);
  assert.equal(rows.find((row) => row.entry.id === "kokoro-82m")?.state, "installed");
  assert.equal(rows.find((row) => row.entry.id === "dia-1-6b")?.state, "not-installed");
  const names = addonPackages(false, false, false, true).map((item) => item.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes("misaki") && names.includes("en-core-web-sm") && !names.includes("torch"));
  assert.ok(addonRequirementArguments(addonPackages(false, false, false, true)).some((arg) => arg.startsWith("en-core-web-sm @ https://github.com/explosion/spacy-models/")));
  const probe = (packages: Record<string, string | null>) => ({ event: "probe" as const, protocol: 1 as const, python: "3.12.16", executable: "/x/python3", prefix: "/x", virtualEnvironment: true, machine: "arm64", packages });
  assert.equal(assessPythonProbe(probe({ mlx: "0.32.4", "mlx-audio": null })).speechModels?.ok, false);
  assert.equal(assessPythonProbe(probe({ mlx: "0.32.4", "mlx-audio": "0.6.4" })).speechModels?.ok, true);
});

test("classifyGatedDownload: 401 and 403 are licence states, other failures are not", async () => {
  const { classifyGatedDownload } = await import("../src/document-parser-models.js");
  assert.deepEqual(classifyGatedDownload("403 Client Error. Cannot access gated repo for url https://huggingface.co/sesame/csm-1b"), { gated: true, status: 403 });
  assert.deepEqual(classifyGatedDownload("401 Client Error: Unauthorized"), { gated: true, status: 401 });
  assert.equal(classifyGatedDownload("Access to model sesame/csm-1b is restricted. You must have access to it and be authenticated.").gated, true);
  assert.equal(classifyGatedDownload("ConnectionError: Max retries exceeded with url").gated, false);
});
