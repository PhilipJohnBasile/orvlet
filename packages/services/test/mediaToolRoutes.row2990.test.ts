// Run with: pnpm exec tsx --test packages/services/test/mediaToolRoutes.row2990.test.ts
// Row 2990: the three open image generators (Bonsai Image ternary 4B, GLM-Image, HunyuanImage 3.0)
// are Create-tab local tool routes (specs/media-tool-routes.md). Exercises the route catalog,
// size-multiple validation, and an offline end-to-end MediaCreationHost verification suite with
// deterministic stand-in runners (no multi-GB GPU inference or network calls).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  OPEN_IMAGE_TOOL_ROUTES,
  findOpenImageToolRouteSpec,
  parseMediaToolRoutes,
  validateOpenImageToolSize,
} from "@orvlet/shared/media-tool-routes";
import { createMediaCreationHost, type MediaCreationHost } from "../src/media-creation/mediaCreationHost.js";
import type { MediaJobRecord } from "../src/media-creation/mediaCreationTypes.js";

const fixture = resolve(import.meta.dirname, "../../../tests/fixtures/media-routes.row2990.json");
const scripts = resolve(import.meta.dirname, "../../../scripts/media-tools");

async function waitForJob(host: MediaCreationHost, workspace: { workspacePath: string }, jobId: string): Promise<MediaJobRecord> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const job = (await host.list({ workspace })).find((entry) => entry.jobId === jobId);
    if (job && ["succeeded", "failed", "canceled", "interrupted"].includes(job.state)) return job;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Job ${jobId} did not finish within 20s`);
}

test("Bonsai, GLM-Image and HunyuanImage are local Create-tab image routes with catalog specs", () => {
  const parsed = parseMediaToolRoutes(readFileSync(fixture, "utf8"));
  assert.equal(parsed.problem, undefined);
  const routes = parsed.file?.routes ?? [];
  assert.deepEqual(routes.map((route) => route.id).sort(), ["bonsai-image", "glm-image", "hunyuan-image"]);
  for (const route of routes) {
    assert.equal(route.on, "local");
    assert.deepEqual(route.modalities.image, { maxCount: 1, acceptsInputAssets: false });
    const spec = findOpenImageToolRouteSpec(`local:tool:${route.id}`);
    assert.ok(spec, `missing catalog spec for ${route.id}`);
    assert.equal(spec.model, route.model);
  }
  assert.equal(OPEN_IMAGE_TOOL_ROUTES.length, 3);
  assert.equal(findOpenImageToolRouteSpec("local:tool:bonsai-image")?.lane, "standard");
  assert.equal(findOpenImageToolRouteSpec("local:tool:glm-image")?.lane, "exclusive");
  assert.equal(findOpenImageToolRouteSpec("local:tool:hunyuan-image")?.lane, "exclusive");
  assert.equal(validateOpenImageToolSize("local:tool:bonsai-image", "1024x1024"), null);
  assert.match(validateOpenImageToolSize("local:tool:bonsai-image", "500x500") ?? "", /multiples of 16/u);
  assert.equal(validateOpenImageToolSize("local:tool:glm-image", "512x512"), null);
  assert.match(validateOpenImageToolSize("local:tool:glm-image", "528x528") ?? "", /multiples of 32/u);
});

test("each route's wrapper script exists in this checkout", () => {
  const parsed = parseMediaToolRoutes(readFileSync(fixture, "utf8"));
  const wrappers = (parsed.file?.routes ?? []).map((route) => route.command.find((argument) => argument.startsWith("scripts/media-tools/")));
  assert.deepEqual(wrappers, [
    "scripts/media-tools/orvlet_bonsai_image.py",
    "scripts/media-tools/orvlet_glm_image.py",
    "scripts/media-tools/orvlet_hunyuan_image.py",
  ]);
  for (const wrapper of wrappers) assert.ok(existsSync(resolve(scripts, wrapper!.split("/").at(-1)!)), wrapper);
});

test("offline Create-tab MediaCreationHost verification executes Bonsai, GLM-Image and HunyuanImage wrappers end-to-end", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row2990-host-"));
  try {
    const dataRoot = join(root, "data");
    const workspacePath = join(root, "project");
    const studioDir = join(root, "bonsai-studio");
    const hymlxDir = join(root, "hymlx");
    const siteDir = join(root, "site");
    const bonsaiModel = join(root, "models", "bonsai");
    const glmModel = join(root, "models", "glm");
    const hunyuanModel = join(root, "models", "hunyuan");
    for (const dir of [
      join(dataRoot, "media-routes", "v1"),
      workspacePath,
      join(studioDir, "backend"),
      join(studioDir, "mlx"),
      join(hymlxDir, "tools"),
      siteDir,
      bonsaiModel,
      glmModel,
      hunyuanModel,
    ]) {
      await mkdir(dir, { recursive: true });
    }

    // Stand-in MLX & Bonsai pipeline in studioDir
    await writeFile(join(studioDir, "mlx", "__init__.py"), "");
    await writeFile(
      join(studioDir, "mlx", "core.py"),
      "class _R:\n  def seed(self, s): pass\nrandom = _R()\ndef get_peak_memory(): return 3000000000\n",
    );
    await writeFile(join(studioDir, "backend", "__init__.py"), "");
    await writeFile(
      join(studioDir, "backend", "pipeline.py"),
      "import os\n" +
        "class PipelineConfig:\n  def __init__(self, **kw): self.kw = kw\n" +
        "class FluxPipeline:\n" +
        "  def __init__(self, cfg):\n    assert os.environ.get('HF_HUB_OFFLINE') == '1'\n" +
        "  def generate_png(self, prompt, seed, steps, height, width):\n" +
        "    return b'\\x89PNG\\r\\n\\x1a\\nbonsai:' + f'{seed}:{width}x{height}:{steps}'.encode()\n",
    );

    // Stand-in torch & diffusers in siteDir for GLM-Image
    await writeFile(
      join(siteDir, "torch.py"),
      "bfloat16 = 'bf16'\nclass Generator:\n  def __init__(self, device='cpu'): self.seed = 0\n  def manual_seed(self, s): self.seed = s; return self\n",
    );
    await writeFile(
      join(siteDir, "diffusers.py"),
      "import os\n" +
        "class _Img:\n  def __init__(self, b): self.b = b\n  def convert(self, m): return self\n  def tobytes(self): return self.b\n" +
        "  def save(self, p): open(p, 'wb').write(b'\\x89PNG\\r\\n\\x1a\\nglm:' + self.b)\n" +
        "class _Res:\n  def __init__(self, i): self.images = [i]\n" +
        "class GlmImagePipeline:\n" +
        "  @classmethod\n  def from_pretrained(cls, d, torch_dtype=None, local_files_only=False):\n    assert os.environ.get('HF_HUB_OFFLINE') == '1'\n    assert local_files_only is True\n    return cls()\n" +
        "  def to(self, dev): return self\n" +
        "  def __call__(self, prompt, height, width, num_inference_steps, generator, **kw):\n" +
        "    return _Res(_Img(f'{generator.seed}:{width}x{height}:{num_inference_steps}'.encode()))\n",
    );

    // Stand-in tools/dream.py in hymlxDir for HunyuanImage 3.0
    await writeFile(
      join(hymlxDir, "tools", "dream.py"),
      "import os, sys\n" +
        "assert os.environ.get('HF_HUB_OFFLINE') == '1'\n" +
        "outdir = sys.argv[sys.argv.index('--outdir') + 1]\n" +
        "name = sys.argv[sys.argv.index('--names') + 1]\n" +
        "seed = sys.argv[sys.argv.index('--seed') + 1]\n" +
        "size = sys.argv[sys.argv.index('--size') + 1]\n" +
        "open(os.path.join(outdir, name + '.png'), 'wb').write(b'\\x89PNG\\r\\n\\x1a\\nhunyuan:' + f'{seed}:{size}'.encode())\n",
    );

    const routesFile = {
      schema: 1,
      routes: [
        {
          id: "bonsai-image",
          label: "Bonsai Image ternary 4B (MLX 2-bit)",
          on: "local",
          command: [
            "/usr/bin/python3",
            "-I",
            join(scripts, "orvlet_bonsai_image.py"),
            "--studio-dir",
            studioDir,
            "--model-dir",
            bonsaiModel,
          ],
          model: "prism-ml/bonsai-image-ternary-4B-mlx-2bit",
          license: "Apache-2.0",
          modalities: { image: { maxCount: 1, acceptsInputAssets: false } },
          timeoutMinutes: 5,
        },
        {
          id: "glm-image",
          label: "GLM-Image (bf16 MPS)",
          on: "local",
          command: [
            "/usr/bin/python3",
            join(scripts, "orvlet_glm_image.py"),
            "--model-dir",
            glmModel,
            "--device",
            "cpu",
          ],
          env: { PYTHONPATH: siteDir },
          model: "zai-org/GLM-Image",
          license: "MIT",
          modalities: { image: { maxCount: 1, acceptsInputAssets: false } },
          timeoutMinutes: 5,
        },
        {
          id: "hunyuan-image",
          label: "HunyuanImage 3.0 (nf4 MLX)",
          on: "local",
          command: [
            "/usr/bin/python3",
            "-I",
            join(scripts, "orvlet_hunyuan_image.py"),
            "--runner-dir",
            hymlxDir,
            "--model-dir",
            hunyuanModel,
          ],
          model: "tencent/HunyuanImage-3.0",
          license: "Tencent Hunyuan Community License",
          modalities: { image: { maxCount: 1, acceptsInputAssets: false } },
          timeoutMinutes: 5,
        },
      ],
    };
    const routesFilePath = join(dataRoot, "media-routes", "v1", "routes.json");
    await writeFile(routesFilePath, JSON.stringify(routesFile, null, 2));

    const host = createMediaCreationHost({
      rootDir: () => join(dataRoot, "jobs"),
      toolRoutes: { path: () => routesFilePath, runnerHost: { env: process.env } },
    });
    const workspace = { workspacePath };
    const listed = await host.listRoutes({ workspace });
    for (const id of ["local:tool:bonsai-image", "local:tool:glm-image", "local:tool:hunyuan-image"]) {
      const found = listed.find((entry) => entry.routeId === id);
      assert.ok(found, `missing route ${id}`);
      assert.equal(found.available, true);
      assert.equal(found.kind, "local");
    }

    for (const routeId of ["local:tool:bonsai-image", "local:tool:glm-image", "local:tool:hunyuan-image"]) {
      const submitted = await host.submit({
        workspace,
        routeId,
        modality: "image",
        prompt: "a red kettle and ceramic cup on a wooden table",
        count: 1,
        settings: { size: "512x512", steps: 4, seed: 7, verifySeed: true },
      });
      assert.equal(submitted.ok, true, JSON.stringify(submitted));
      if (!submitted.ok) continue;
      const done = await waitForJob(host, workspace, submitted.job.jobId);
      assert.equal(done.state, "succeeded", `${routeId} failed: ${done.message ?? ""}`);
      assert.equal(done.routeId, routeId);
      assert.equal(done.artifacts.length, 1);
      const artifact = done.artifacts[0]!;
      assert.equal(artifact.mime, "image/png");
      const provenance = JSON.parse(
        await readFile(join(workspacePath, artifact.provenancePath), "utf8"),
      ) as { model?: string; tool?: { contract?: string; license?: string; seedReproducible?: boolean; offlineGuard?: boolean; progress?: { phase?: string } } };
      assert.ok(provenance.model);
      assert.ok(provenance.tool?.license);
      assert.equal(provenance.tool?.contract, "orvlet.media-tool/1");
      assert.equal(provenance.tool?.seedReproducible, true);
      assert.equal(provenance.tool?.offlineGuard, true);
      assert.equal(provenance.tool?.progress?.phase, "completed");
    }

    // Invalid size (non-multiple of 32 for GLM-Image) is refused by the wrapper and fails the job cleanly.
    const bad = await host.submit({
      workspace,
      routeId: "local:tool:glm-image",
      modality: "image",
      prompt: "a red kettle",
      count: 1,
      settings: { size: "528x528", steps: 4, seed: 7 },
    });
    assert.equal(bad.ok, true);
    if (bad.ok) {
      const failed = await waitForJob(host, workspace, bad.job.jobId);
      assert.equal(failed.state, "failed");
      assert.equal(failed.artifacts.length, 0);
    }
    await host.disposeAllAndWait();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
