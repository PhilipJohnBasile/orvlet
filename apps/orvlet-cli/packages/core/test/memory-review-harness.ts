// Shared fixture of the memory review tests (specs/memory-review-corrections.md): a temporary CLI
// storage root with project memory folders, and the four memory tools through the real tool
// executor and permission service, with a scripted approval answer.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CollaborationMode, SessionEvent, SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { resolveProjectMemoryRoot } from "../src/memory/project-root.ts";
import { FileMemoryStore } from "../src/memory/store.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { memoryToolEntries } from "../src/tool/handlers/memory-tools.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

export interface ReviewFixture {
  base: string;
  cliRoot: string;
  memoryRoot: string;
  otherMemoryRoot: string;
  workspace: string;
  fileSystem: NodeFileSystemAdapter;
  store(root?: string, now?: () => number): FileMemoryStore;
  cleanup(): Promise<void>;
}

export async function reviewFixture(): Promise<ReviewFixture> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-memory-review-"));
  const cliRoot = join(base, "home", ".orvlet", "cli");
  const workspace = join(base, "project");
  const otherWorkspace = join(base, "other-project");
  await mkdir(workspace, { recursive: true });
  await mkdir(otherWorkspace, { recursive: true });
  const memoryRoot = resolveProjectMemoryRoot({ cliStorageRoot: cliRoot, workspacePath: workspace });
  const otherMemoryRoot = resolveProjectMemoryRoot({ cliStorageRoot: cliRoot, workspacePath: otherWorkspace });
  await mkdir(memoryRoot, { recursive: true });
  await mkdir(otherMemoryRoot, { recursive: true });
  const fileSystem = new NodeFileSystemAdapter();
  return {
    base,
    cliRoot,
    memoryRoot,
    otherMemoryRoot,
    workspace,
    fileSystem,
    store: (root = memoryRoot, now) => new FileMemoryStore({ fileSystem, rootDir: root, ...(now ? { now } : {}) }),
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

export function memoryTools(
  fx: ReviewFixture,
  options: { mode?: CollaborationMode; approve?: boolean; memoryRoot?: string | null; sessionId?: string } = {},
) {
  const registry = createToolRegistry();
  for (const entry of memoryToolEntries) registry.register(entry);
  const asked: string[] = [];
  const askOptions: unknown[] = [];
  const permissions: string[] = [];
  const events: SessionEvent[] = [];
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        asked.push(request.toolName ?? "tool");
        askOptions.push((request as { optionsPolicy?: unknown }).optionsPolicy);
        permissions.push(`${request.riskLevel} ${request.ruleId}`);
        return options.approve ? { decision: "allow" } : { decision: "deny", reason: "Denied by the test" };
      },
    },
    emitEvent: async (event: SessionEvent) => {
      events.push(event);
    },
    sessionId: (options.sessionId ?? "session") as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    fileSystemPort: fx.fileSystem,
    getMemoryRoot: () => (options.memoryRoot === null ? undefined : (options.memoryRoot ?? fx.memoryRoot)),
    workingDirectory: fx.workspace,
    workspaceRoot: fx.workspace,
    mode: options.mode ?? "build",
  } as never);
  let counter = 0;
  return {
    asked,
    askOptions,
    permissions,
    events,
    call: async (name: string, input: Record<string, unknown>) => {
      counter += 1;
      const result = await instance.execute({ id: `call_${counter}`, name, input });
      return { result, output: result.output as { status: string; text: string; names?: string[] } | undefined };
    },
  };
}

export function lastChangeId(events: readonly SessionEvent[]): string {
  const found = events.filter((event) => event.type === "memory_changed").at(-1);
  if (!found) throw new Error("no memory_changed event");
  return (found.payload as { changeId: string }).changeId;
}
