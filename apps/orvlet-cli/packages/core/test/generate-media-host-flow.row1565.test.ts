// Row 1565: GenerateMedia through the real tool executor, permission broker, protocol port and the
// Local Host media service (specs/media-creation-jobs.md): approval gates the job; the Host runs it on
// its local route and the artifact lands under .orvlet/media.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { generateMediaToolEntry } from "../src/tool/handlers/generate-media.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createProtocolMediaGenerationPort } from "../../bootstrap/src/orvlet-protocol/media-generation-port.ts";
import { orvletGenerateMediaRequestParamsSchema } from "../../../../../packages/shared/src/media-studio.ts";
import { createMediaCreationHost } from "../../../../../packages/services/src/media-creation/mediaCreationHost.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);

test("GenerateMedia approval gates the Host job and the artifact is retained in the workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-generate-media-"));
  try {
    const host = createMediaCreationHost({
      rootDir: () => join(root, ".jobs"),
      engine: {
        media: {
          generateImage: async () => ({ model: "fixture/sd", images: [{ seed: 5, png: PNG }], width: 64, height: 64, steps: 2, seconds: 0.1 }) as never,
          synthesize: async () => new Uint8Array(),
          listVoices: async () => [],
        },
        chosenImageModel: async () => "fixture/sd",
        chosenVoice: async () => undefined,
      },
    });
    const workspace = { workspacePath: root, workspaceKey: root };
    const port = createProtocolMediaGenerationPort(
      {
        async requestClient(_method: string, params: unknown, schema: { parse(value: unknown): unknown }, options: { signal?: AbortSignal }) {
          const parsed = orvletGenerateMediaRequestParamsSchema.parse(params);
          return schema.parse(await host.generateForAgent(parsed, options.signal ?? new AbortController().signal));
        },
      } as never,
      workspace,
    );
    const registry = createToolRegistry();
    registry.register(generateMediaToolEntry);
    let approval: "allow" | "deny" = "deny";
    let asked = 0;
    const executor = new ToolExecutorImpl({
      registry,
      permissionService: new PermissionService(),
      permissionBroker: { requestPermission: async () => { asked += 1; return approval === "allow" ? { decision: "allow", reason: "ok" } : { decision: "deny", reason: "no" }; } },
      emitEvent: async () => undefined,
      sessionId: "session-1565" as SessionId,
      sessionStore: { getSession: async () => ({ projectID: "p" }), getProjectPermission: async () => null, saveProjectPermission: async () => null } as never,
      fileSystemPort: new NodeFileSystemAdapter(),
      mediaGenerationPort: port,
      workingDirectory: root,
      workspaceRoot: root,
      mode: "build",
    });
    const call = (id: string) => executor.execute({ id, name: "GenerateMedia", input: { prompt: "a lighthouse", modality: "image", size: "64x64", seed: 5 } });
    const denied = await call("c1");
    assert.equal(denied.success, false);
    assert.equal(asked, 1);
    approval = "allow";
    const allowed = await call("c2");
    assert.equal(allowed.success, true, JSON.stringify(allowed).slice(0, 800));
    const output = (allowed as { output?: { status: string; artifacts: { path: string }[] } }).output;
    assert.equal(output?.status, "success", JSON.stringify(allowed).slice(0, 800));
    assert.deepEqual(new Uint8Array(await readFile(join(root, output!.artifacts[0]!.path))), PNG);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
