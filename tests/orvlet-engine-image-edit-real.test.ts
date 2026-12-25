// A real local image edit end to end (specs/orvlet-engine-image-editing.md, "Verification"): the
// GenerateImage tool with its permission flow and workspace file system, the protocol port, the
// Host mapping and generator, the engine media client, and a built Orvlet Engine process serving a
// local safetensors Stable Diffusion model. Runs only when ORVLET_ENGINE_TEST_BINARY names a built
// engine, ORVLET_ENGINE_TEST_IMAGE_EDIT_HOME a home whose Hugging Face cache holds the model and
// ORVLET_ENGINE_TEST_IMAGE_EDIT_MODEL its id. Nothing is downloaded; the engine runs with a scratch
// HOME and state folder. ORVLET_ENGINE_TEST_IMAGE_OUTPUT, when set, receives the PNGs.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionId } from "@orvlet/contracts";
import { decodePng, encodePng } from "./support/png.ts";
import { NodeFileSystemAdapter } from "../apps/orvlet-cli/packages/adapters/src/fs/index.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { generateImageToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/generate-image.ts";
import { readToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/read.ts";
import { createToolRegistry } from "../apps/orvlet-cli/packages/core/src/tool/registry.ts";
import { ToolExecutorImpl } from "../apps/orvlet-cli/packages/core/src/tool/executor/impl.ts";
import { createProtocolImageGenerationPort } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/image-generation-port.ts";
import { orvletGenerateImageRequestParamsSchema } from "../packages/shared/src/engine-images.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import {
  agentImageRequestFromParams,
  createAgentImageGenerator,
} from "../packages/services/src/model-provider/agentImageGeneration.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const engineBinary = process.env.ORVLET_ENGINE_TEST_BINARY;
const editHome = process.env.ORVLET_ENGINE_TEST_IMAGE_EDIT_HOME;
const editModel = process.env.ORVLET_ENGINE_TEST_IMAGE_EDIT_MODEL;
const outputFolder = process.env.ORVLET_ENGINE_TEST_IMAGE_OUTPUT;
const SIDE = 256;
const SOURCE_RGB: [number, number, number] = [40, 80, 160];
const inMask = (x: number, y: number) => x >= 64 && x < 192 && y >= 64 && y < 192;

test(
  "a real local Stable Diffusion model edits a workspace PNG through GenerateImage",
  {
    skip: engineBinary && editHome && editModel ? false : "set ORVLET_ENGINE_TEST_BINARY, ORVLET_ENGINE_TEST_IMAGE_EDIT_HOME and _MODEL",
    timeout: 600_000,
  },
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "orvlet-image-edit-real-"));
    const root = await realpath(scratch);
    const workspace = join(root, "workspace");
    await Promise.all([mkdir(join(workspace, "art"), { recursive: true }), mkdir(join(root, "home")), mkdir(join(root, "state"))]);
    const token = randomBytes(32).toString("hex");
    const engine = await startOrvletEngineProcess({
      executablePath: engineBinary!,
      token,
      env: { ...process.env, HOME: join(root, "home") },
      engineOptions: { idleUnloadSeconds: 60, promptReuse: false, home: editHome!, imageModel: editModel!, stateDirectory: join(root, "state") },
      logger: { info() {}, warn() {} },
      startTimeoutMs: 120_000,
    });
    try {
      const source = encodePng(SIDE, () => SOURCE_RGB);
      const mask = encodePng(SIDE, (x, y) => (inMask(x, y) ? [255, 255, 255] : [0, 0, 0]));
      await writeFile(join(workspace, "art", "source.png"), source);
      await writeFile(join(workspace, "art", "mask.png"), mask);
      const media = createOrvletEngineMediaService({
        endpoint: async () => ({ baseUrl: `http://127.0.0.1:${engine.port}/v1`, token, generation: 1 }),
      });
      const generator = createAgentImageGenerator(media, async () => editModel);
      const workspaceRef = { workspacePath: workspace, workspaceKey: workspace };
      const port = createProtocolImageGenerationPort(
        {
          async requestClient(_method: string, params: unknown, schema: { parse(value: unknown): unknown }, options: { signal?: AbortSignal }) {
            const parsed = orvletGenerateImageRequestParamsSchema.parse(params);
            return schema.parse(await generator(agentImageRequestFromParams(parsed, parsed.workspace, options.signal ?? new AbortController().signal)));
          },
        } as never,
        workspaceRef,
      );
      const registry = createToolRegistry();
      registry.register(readToolEntry);
      registry.register(generateImageToolEntry);
      const executor = new ToolExecutorImpl({
        registry,
        permissionService: new PermissionService(),
        permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
        emitEvent: async () => undefined,
        sessionId: "session-image-edit-real" as SessionId,
        sessionStore: {
          getSession: async () => ({ projectID: "project-image-edit-real" }),
          getProjectPermission: async () => null,
          saveProjectPermission: async () => null,
        } as never,
        fileSystemPort: new NodeFileSystemAdapter(),
        imageGenerationPort: port,
        workingDirectory: workspace,
        workspaceRoot: workspace,
        mode: "build",
      });

      const runs: Record<string, unknown>[] = [];
      for (const [name, extra] of [
        ["masked", { mask_path: "art/mask.png" }],
        ["unmasked", {}],
      ] as const) {
        const started = Date.now();
        const result = await executor.execute({
          id: `call-real-${name}`,
          name: "GenerateImage",
          input: { prompt: "a shiny red apple", path: `art/${name}.png`, source_path: "art/source.png", strength: 0.9, steps: 8, seed: 42, ...extra },
        });
        assert.equal(result.success, true, JSON.stringify(result));
        const written = await readFile(join(workspace, "art", `${name}.png`));
        const { width, height, rgb } = decodePng(written);
        assert.equal(width, SIDE);
        assert.equal(height, SIDE);
        let changedInside = 0, changedOutside = 0, changedTotal = 0;
        for (let y = 0; y < SIDE; y += 1) {
          for (let x = 0; x < SIDE; x += 1) {
            const offset = (y * SIDE + x) * 3;
            const same = rgb[offset] === SOURCE_RGB[0] && rgb[offset + 1] === SOURCE_RGB[1] && rgb[offset + 2] === SOURCE_RGB[2];
            if (!same) changedTotal += 1;
            if (inMask(x, y)) { if (!same) changedInside += 1; } else if (!same) changedOutside += 1;
          }
        }
        runs.push({ name, seconds: (Date.now() - started) / 1000, bytes: written.length, changedInside, changedOutside, changedTotal, output: (result as { output?: unknown }).output });
        if (outputFolder) await copyFile(join(workspace, "art", `${name}.png`), join(outputFolder, `tool-${name}.png`));
        if (name === "masked") {
          assert.equal(changedOutside, 0, "black mask pixels keep the source exactly");
          assert.ok(changedInside > (128 * 128) / 2, `the white region changes (${changedInside})`);
        } else {
          assert.ok(changedTotal > (SIDE * SIDE) / 2, `an unmasked edit changes the image (${changedTotal})`);
        }
      }
      // The agent's usual flow at the model's native size: generate a picture, then edit part of it.
      const big = 512;
      const inBigMask = (x: number, y: number) => x >= 160 && x < 352 && y >= 192 && y < 384;
      await writeFile(join(workspace, "art", "table-mask.png"), encodePng(big, (x, y) => (inBigMask(x, y) ? [255, 255, 255] : [0, 0, 0])));
      const table = await executor.execute({
        id: "call-real-table",
        name: "GenerateImage",
        input: { prompt: "a photo of an empty wooden kitchen table, natural light", path: "art/table.png", size: "512x512", steps: 20, seed: 7 },
      });
      assert.equal(table.success, true, JSON.stringify(table));
      const tablePng = await readFile(join(workspace, "art", "table.png"));
      const edited = await executor.execute({
        id: "call-real-apple",
        name: "GenerateImage",
        input: {
          prompt: "a shiny red apple on a wooden kitchen table, natural light",
          path: "art/table-apple.png",
          source_path: "art/table.png",
          mask_path: "art/table-mask.png",
          strength: 0.95,
          steps: 20,
          seed: 11,
        },
      });
      assert.equal(edited.success, true, JSON.stringify(edited));
      const before = decodePng(tablePng).rgb;
      const after = decodePng(await readFile(join(workspace, "art", "table-apple.png")));
      assert.equal(after.width, big);
      let tableInside = 0, tableOutside = 0;
      for (let y = 0; y < big; y += 1) {
        for (let x = 0; x < big; x += 1) {
          const offset = (y * big + x) * 3;
          const same = after.rgb[offset] === before[offset] && after.rgb[offset + 1] === before[offset + 1] && after.rgb[offset + 2] === before[offset + 2];
          if (inBigMask(x, y)) { if (!same) tableInside += 1; } else if (!same) tableOutside += 1;
        }
      }
      runs.push({ name: "table-then-apple", changedInside: tableInside, changedOutside: tableOutside, output: (edited as { output?: unknown }).output });
      assert.equal(tableOutside, 0, "outside the mask the generated table is kept exactly");
      assert.ok(tableInside > (192 * 192) / 2, `the masked area is repainted (${tableInside})`);
      assert.deepEqual(await readFile(join(workspace, "art", "table.png")), tablePng, "the edited source is unchanged");
      if (outputFolder) {
        await copyFile(join(workspace, "art", "table.png"), join(outputFolder, "tool-table.png"));
        await copyFile(join(workspace, "art", "table-apple.png"), join(outputFolder, "tool-table-apple.png"));
        await copyFile(join(workspace, "art", "table-mask.png"), join(outputFolder, "tool-table-mask.png"));
      }

      console.log(`[image edit real tool] ${JSON.stringify(runs)}`);
      assert.deepEqual(await readFile(join(workspace, "art", "source.png")), source, "the source is unchanged");
      assert.deepEqual(await readFile(join(workspace, "art", "mask.png")), mask, "the mask is unchanged");
      assert.deepEqual((await readdir(join(workspace, "art"))).sort(), [
        "mask.png", "masked.png", "source.png", "table-apple.png", "table-mask.png", "table.png", "unmasked.png",
      ]);
    } finally {
      await engine.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  },
);
