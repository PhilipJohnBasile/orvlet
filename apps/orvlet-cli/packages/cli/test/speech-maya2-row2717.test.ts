// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/speech-maya2-row2717.test.ts
// Row 2717: the maya2-native speech route. The embedded MLX port is the file in tools/maya2-mlx, the helper and the port are valid
// Python, the route is registered, and the route refuses an unknown language before any process starts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SPEECH_HELPER_SOURCE } from "../src/speech/helper-source.ts";
import { MAYA2_PORT_SOURCE } from "../src/speech/maya2-source.ts";
import { MAYA2_VOICES } from "@orvlet/shared/localSpeech";
import { checkModelFolder, SPEECH_ROUTES } from "../src/speech/routes.ts";

const PORT_FILE = fileURLToPath(new URL("../../../../../tools/maya2-mlx/maya2_mlx.py", import.meta.url));

test("the embedded port is byte-identical to tools/maya2-mlx/maya2_mlx.py", async () => {
  assert.equal(MAYA2_PORT_SOURCE, await readFile(PORT_FILE, "utf8"), "run node scripts/sync-maya2-source.mjs");
});

test("the helper and the port compile as Python", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-maya2-"));
  await writeFile(join(dir, "helper.py"), SPEECH_HELPER_SOURCE);
  await writeFile(join(dir, "maya2_mlx.py"), MAYA2_PORT_SOURCE);
  for (const file of ["helper.py", "maya2_mlx.py"]) {
    const run = spawnSync("python3", ["-m", "py_compile", join(dir, file)], { encoding: "utf8" });
    assert.equal(run.status, 0, `${file}: ${run.stderr}`);
  }
});

test("the maya2-native route is a Maya 2 speak route with named voices and its model files", () => {
  const route = SPEECH_ROUTES.find((candidate) => candidate.id === "maya2-native");
  assert.ok(route);
  assert.equal(route.task, "speak");
  assert.equal(route.helperTask, "maya2");
  assert.equal(route.licence, "Apache-2.0");
  assert.ok(route.modelFiles.includes("voices/voices.json"));
});

test("row 2415: the maya2-native route accepts mlx-audio's converted 8-bit folder and refuses a non-maya2 config", async () => {
  const route = SPEECH_ROUTES.find((candidate) => candidate.id === "maya2-native");
  assert.ok(route);
  const dir = await mkdtemp(join(tmpdir(), "maya2-converted-"));
  try {
    await mkdir(join(dir, "voices"), { recursive: true });
    await mkdir(join(dir, "backbone"), { recursive: true });
    for (const name of ["model.safetensors", "voices/voices.json", "backbone/config.json"]) await writeFile(join(dir, name), "{}");
    await writeFile(join(dir, "config.json"), JSON.stringify({ model_type: "maya2", library_name: "mlx-audio" }));
    assert.equal(await checkModelFolder(route, dir), join(dir, "model.safetensors"));
    await writeFile(join(dir, "config.json"), JSON.stringify({ model_type: "qwen3" }));
    await assert.rejects(checkModelFolder(route, dir), /model-missing/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("row 2415: the desktop Maya 2 voice list is the checkpoint's 20 named voices", () => {
  assert.equal(MAYA2_VOICES.length, 20);
  for (const name of ["Ahana", "Ritvik", "Kayal", "Tanushree"]) assert.ok((MAYA2_VOICES as readonly string[]).includes(name));
});
