// Row 585 independent review: prove separate Write and Read decisions precede source/mask access,
// outside-project paths follow the existing approval policy, and failures create no output. The
// fixture PNGs exercise transport/admission only; native ImageIO decoding and diffusion parity are
// separate gates.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  FileSystemReadBytesRequest,
  FileSystemReadBytesResult,
  GenerateImageOutput,
  PermissionBrokerRequest,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { generateImageToolEntry } from "../src/tool/handlers/generate-image.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 7]);
const RESULT_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

class TrackingFileSystem extends NodeFileSystemAdapter {
  constructor(private readonly timeline: string[]) {
    super();
  }

  override async readBinaryFile(
    request: FileSystemReadBytesRequest,
  ): Promise<FileSystemReadBytesResult> {
    this.timeline.push(`read:${request.path}`);
    return super.readBinaryFile(request);
  }
}

async function withFolders<T>(run: (workspace: string, outside: string) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-row585-"));
  await Promise.all([mkdir(join(base, "workspace")), mkdir(join(base, "outside"))]);
  const [workspace, outside] = await Promise.all([
    realpath(join(base, "workspace")),
    realpath(join(base, "outside")),
  ]);
  try {
    return await run(workspace, outside);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function makeExecutor(
  root: string,
  timeline: string[],
  options: {
    rules?: PermissionRuleset;
    decide: (request: PermissionBrokerRequest) => "allow" | "deny";
    failGeneration?: boolean;
  },
) {
  const registry = createToolRegistry();
  registry.register(readToolEntry);
  registry.register(generateImageToolEntry);
  const approvals: PermissionBrokerRequest[] = [];
  const generatorCalls: Array<Record<string, unknown>> = [];
  const fileSystemPort = new TrackingFileSystem(timeline);
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        approvals.push(request);
        timeline.push(`approval:${request.toolName}:${request.optionsPolicy ?? "default"}`);
        return options.decide(request) === "allow"
          ? { decision: "allow", reason: "Approved once" }
          : { decision: "deny", reason: "Denied by the user" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session-row585" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project-row585" }),
      getProjectPermission: async () => options.rules ?? null,
      saveProjectPermission: async (input: { permission: PermissionRuleset }) => input.permission,
    } as never,
    fileSystemPort,
    imageGenerationPort: {
      async generate(request) {
        timeline.push("generate");
        generatorCalls.push(request as unknown as Record<string, unknown>);
        if (options.failGeneration) throw new Error("The selected model cannot edit this image.");
        return {
          png: RESULT_PNG,
          width: 256,
          height: 256,
          seed: request.seed ?? 9,
          steps: request.steps ?? 4,
          model: "fixture/sd",
          seconds: 0.2,
        };
      },
    },
    workingDirectory: root,
    workspaceRoot: root,
    externalDirectoryExemptions: { readWrite: [], readOnly: [] },
    mode: "build",
  });
  let index = 0;
  return {
    executor,
    approvals,
    generatorCalls,
    call(input: Record<string, unknown>) {
      return executor.execute({ id: `call-row585-${index++}`, name: "GenerateImage", input });
    },
  };
}

function editPermissionRules(root: string): PermissionRuleset {
  return {
    version: 1,
    allow: [{ toolName: "Edit", ruleContent: "edited.png" }],
    ask: [
      { toolName: "Read", ruleContent: join(root, "source.png") },
      { toolName: "Read", ruleContent: join(root, "mask.png") },
    ],
  };
}

const editInput = {
  prompt: "replace the cloudy sky with a blue sky",
  path: "edited.png",
  source_path: "source.png",
  mask_path: "mask.png",
  strength: 0.55,
  size: "256x256",
  steps: 8,
  seed: 17,
};

test("destination Write denial happens before any source or mask read approval", async () => {
  await withFolders(async (workspace) => {
    await writeFile(join(workspace, "source.png"), PNG);
    await writeFile(join(workspace, "mask.png"), PNG);
    const timeline: string[] = [];
    const { call, approvals, generatorCalls } = makeExecutor(workspace, timeline, {
      decide: () => "deny",
    });

    const result = await call(editInput);

    assert.equal(result.success, false);
    assert.deepEqual(timeline, ["approval:GenerateImage:default"]);
    assert.equal(generatorCalls.length, 0);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.toolName, "GenerateImage");
    assert.deepEqual(approvals[0]?.input, editInput);
    await assert.rejects(readFile(join(workspace, "edited.png")));
  });
});

test("separate Read approvals both precede input bytes reaching the Host, then a new output is written", async () => {
  await withFolders(async (workspace) => {
    await writeFile(join(workspace, "source.png"), PNG);
    await writeFile(join(workspace, "mask.png"), PNG);
    const timeline: string[] = [];
    const { call, approvals, generatorCalls } = makeExecutor(workspace, timeline, {
      rules: editPermissionRules(workspace),
      decide: () => "allow",
    });

    const result = await call(editInput);

    assert.equal(result.success, true);
    assert.deepEqual(timeline, [
      "approval:Read:default",
      "approval:Read:default",
      `read:${join(workspace, "source.png")}`,
      `read:${join(workspace, "mask.png")}`,
      "generate",
    ]);
    assert.deepEqual(
      approvals.map((request) => request.toolName),
      ["Read", "Read"],
    );
    assert.deepEqual(
      approvals.map((request) => (request.input as { file_path?: string }).file_path),
      [join(workspace, "source.png"), join(workspace, "mask.png")],
    );
    assert.equal(generatorCalls.length, 1);
    assert.deepEqual(Buffer.from(generatorCalls[0]?.sourcePng as Uint8Array), PNG);
    assert.deepEqual(Buffer.from(generatorCalls[0]?.maskPng as Uint8Array), PNG);
    assert.equal(generatorCalls[0]?.strength, 0.55);
    assert.equal(generatorCalls[0]?.seed, 17);
    assert.deepEqual(await readFile(join(workspace, "edited.png")), RESULT_PNG);
    assert.deepEqual(await readFile(join(workspace, "source.png")), PNG);
    assert.deepEqual(await readFile(join(workspace, "mask.png")), PNG);
  });
});

test("a source symlink outside the active workspace is refused before reading bytes", async () => {
  await withFolders(async (workspace, outside) => {
    await writeFile(join(outside, "private.png"), PNG);
    await symlink(join(outside, "private.png"), join(workspace, "source.png"));
    await writeFile(join(workspace, "mask.png"), PNG);
    const timeline: string[] = [];
    const { call, approvals, generatorCalls } = makeExecutor(workspace, timeline, {
      rules: {
        version: 1,
        allow: [{ toolName: "Edit", ruleContent: "edited.png" }],
      },
      decide: () => "allow",
    });

    const result = await call(editInput);

    assert.equal(result.success, false);
    assert.match(
      result.error?.message ?? "",
      /must resolve inside the active workspace|symbolic links to outside/u,
    );
    assert.equal(approvals.length, 0);
    assert.deepEqual(timeline, []);
    assert.deepEqual(
      timeline.filter((event) => event.startsWith("read:")),
      [],
    );
    assert.ok(approvals.every((request) => request.toolName === "Read"));
    assert.equal(generatorCalls.length, 0);
    await assert.rejects(readFile(join(workspace, "edited.png")));
  });
});

test("a model refusal after the approved reads never creates the destination PNG", async () => {
  await withFolders(async (workspace) => {
    await writeFile(join(workspace, "source.png"), PNG);
    await writeFile(join(workspace, "mask.png"), PNG);
    const timeline: string[] = [];
    const { call, generatorCalls } = makeExecutor(workspace, timeline, {
      rules: editPermissionRules(workspace),
      decide: () => "allow",
      failGeneration: true,
    });

    const result = await call(editInput);

    assert.equal(result.success, true);
    assert.equal((result.output as GenerateImageOutput).status, "failed");
    assert.match((result.output as GenerateImageOutput).error ?? "", /selected model cannot edit/u);
    assert.deepEqual(timeline, [
      "approval:Read:default",
      "approval:Read:default",
      `read:${join(workspace, "source.png")}`,
      `read:${join(workspace, "mask.png")}`,
      "generate",
    ]);
    assert.equal(generatorCalls.length, 1);
    await assert.rejects(readFile(join(workspace, "edited.png")));
  });
});
