// The Run and Debug workbench protocol between the renderer and the Local Host
// (specs/debug-workbench.md, specs/test-explorer.md). Browser-safe: schemas and pure helpers only.
// The Host parses every request with these schemas and the renderer parses every event again.
import { z } from "zod";

export const DEBUG_WORKBENCH_LIMITS = {
  breakpointsPerWorkspace: 1_000,
  outputRingChars: 64 * 1024,
  snapshotFrames: 50,
  requestFrames: 200,
  variablesPerRequest: 500,
  valueChars: 4 * 1024,
  testItemsPerWorkspace: 20_000,
  failureTextChars: 4 * 1024,
  stackChars: 8 * 1024,
} as const;

const pathText = z.string().min(1).max(4096);

export const debugWorkspaceSchema = z.object({
  workspacePath: pathText,
  workspaceIdentity: z.string().max(2048).optional(),
});
export type DebugWorkspace = z.infer<typeof debugWorkspaceSchema>;

/** The workspace key: `workspaceIdentity?.trim() || workspacePath`. */
export function debugWorkspaceKey(workspace: DebugWorkspace): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

export const debugWorkspaceKeySchema = z.string().min(1).max(4096);

export function parseDebugWorkbenchRequest<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue?.path.length ? ` (${issue.path.join(".")})` : "";
  throw new Error(`Invalid ${what}${where}: ${issue?.message ?? "unexpected value"}`);
}

// Adapters -----------------------------------------------------------------------------------------

export const debugAdapterNameSchema = z.enum(["node", "debugpy", "lldb-dap"]);
export type DebugAdapterName = z.infer<typeof debugAdapterNameSchema>;

export const debugAdapterInfoSchema = z.object({
  name: debugAdapterNameSchema,
  label: z.string(),
  extensions: z.array(z.string()),
  attach: z.array(z.enum(["port", "pid"])),
});
export type DebugAdapterInfo = z.infer<typeof debugAdapterInfoSchema>;

// Breakpoints --------------------------------------------------------------------------------------

export const debugBreakpointSchema = z.object({
  path: pathText,
  line: z.number().int().min(1).max(10_000_000),
  condition: z.string().max(2048).optional(),
  /** Bound by the live session's adapter; absent without a session. */
  verified: z.boolean().optional(),
  /** The line the adapter actually bound, when it differs. */
  boundLine: z.number().int().min(1).optional(),
  message: z.string().max(2048).optional(),
});
export type DebugBreakpoint = z.infer<typeof debugBreakpointSchema>;

export const debugBreakpointTargetSchema = z.object({
  workspace: debugWorkspaceSchema,
  path: pathText,
  line: z.number().int().min(1).max(10_000_000),
});
export type DebugBreakpointTarget = z.infer<typeof debugBreakpointTargetSchema>;

export const debugBreakpointConditionRequestSchema = debugBreakpointTargetSchema.extend({
  condition: z.string().max(2048),
});

export const debugWorkspaceRequestSchema = z.object({ workspace: debugWorkspaceSchema });

// Sessions -----------------------------------------------------------------------------------------

export const debugLaunchRequestSchema = z.object({
  workspace: debugWorkspaceSchema,
  program: pathText,
  args: z.array(z.string().max(4096)).max(200).optional(),
  cwd: pathText.optional(),
  adapter: debugAdapterNameSchema.optional(),
  stopOnEntry: z.boolean().optional(),
}).strict();
export type DebugLaunchRequest = z.infer<typeof debugLaunchRequestSchema>;

/**
 * A launch the Host builds itself ("Debug test"): Node runtime arguments and a label. Never
 * accepted from the renderer (specs/debug-workbench.md, "Security").
 */
export interface DebugInternalLaunchRequest extends DebugLaunchRequest {
  runtimeArgs?: string[];
  label?: string;
}

export const debugAttachRequestSchema = z
  .object({
    workspace: debugWorkspaceSchema,
    adapter: debugAdapterNameSchema,
    host: z.string().max(255).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    pid: z.number().int().min(1).optional(),
  })
  .refine((value) => value.port !== undefined || value.pid !== undefined, { message: "Enter a port or a process id" });
export type DebugAttachRequest = z.infer<typeof debugAttachRequestSchema>;

export const debugControlActionSchema = z.enum(["continue", "pause", "stepOver", "stepIn", "stepOut"]);
export type DebugControlAction = z.infer<typeof debugControlActionSchema>;

const sessionIdSchema = z.string().min(1).max(128);

export const debugControlRequestSchema = z.object({
  workspace: debugWorkspaceSchema,
  sessionId: sessionIdSchema,
  action: debugControlActionSchema,
  threadId: z.number().int().optional(),
});
export type DebugControlRequest = z.infer<typeof debugControlRequestSchema>;

export const debugSessionRequestSchema = z.object({ workspace: debugWorkspaceSchema, sessionId: sessionIdSchema });
export type DebugSessionRequest = z.infer<typeof debugSessionRequestSchema>;

export const debugScopesRequestSchema = debugSessionRequestSchema.extend({ frameId: z.number().int() });
export const debugVariablesRequestSchema = debugSessionRequestSchema.extend({ variablesReference: z.number().int().min(1) });
export const debugEvaluateRequestSchema = debugSessionRequestSchema.extend({
  expression: z.string().min(1).max(8192),
  frameId: z.number().int().optional(),
  context: z.enum(["watch", "repl", "hover"]).optional(),
});
export type DebugEvaluateRequest = z.infer<typeof debugEvaluateRequestSchema>;

export const debugFrameSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  path: z.string().optional(),
  line: z.number().int(),
  column: z.number().int(),
  /** Not user code (runtime internals); shown dimmed. */
  subtle: z.boolean().optional(),
});
export type DebugFrame = z.infer<typeof debugFrameSchema>;

export const debugThreadSchema = z.object({ id: z.number().int(), name: z.string() });

export const debugScopeSchema = z.object({
  name: z.string(),
  variablesReference: z.number().int(),
  expensive: z.boolean().optional(),
});
export type DebugScope = z.infer<typeof debugScopeSchema>;

export const debugVariableSchema = z.object({
  name: z.string(),
  value: z.string(),
  type: z.string().optional(),
  variablesReference: z.number().int(),
});
export type DebugVariable = z.infer<typeof debugVariableSchema>;

export const debugEvaluateResultSchema = z.object({
  result: z.string(),
  type: z.string().optional(),
  variablesReference: z.number().int(),
});
export type DebugEvaluateResult = z.infer<typeof debugEvaluateResultSchema>;

export const debugSessionStateSchema = z.enum(["starting", "running", "stopped", "ended"]);
export type DebugSessionState = z.infer<typeof debugSessionStateSchema>;

export const debugSessionSnapshotSchema = z.object({
  id: sessionIdSchema,
  adapter: debugAdapterNameSchema,
  kind: z.enum(["launch", "attach"]),
  /** Always "user": the workbench's sessions are the user's (the agent's live in its runtime). */
  owner: z.literal("user"),
  label: z.string(),
  state: debugSessionStateSchema,
  stop: z
    .object({
      reason: z.string(),
      description: z.string().optional(),
      threadId: z.number().int().optional(),
    })
    .optional(),
  threads: z.array(debugThreadSchema),
  frames: z.array(debugFrameSchema),
  output: z.string(),
  outputDropped: z.boolean(),
  exitCode: z.number().int().optional(),
  endMessage: z.string().optional(),
  startedAt: z.number(),
});
export type DebugSessionSnapshot = z.infer<typeof debugSessionSnapshotSchema>;

export const debugWorkbenchSnapshotSchema = z.object({
  workspaceKey: debugWorkspaceKeySchema,
  breakpoints: z.array(debugBreakpointSchema),
  session: debugSessionSnapshotSchema.nullable(),
  /** A persistence or detection problem to show once. */
  warning: z.string().optional(),
});
export type DebugWorkbenchSnapshot = z.infer<typeof debugWorkbenchSnapshotSchema>;

// Test Explorer ------------------------------------------------------------------------------------

export const testItemStatusSchema = z.enum(["idle", "queued", "running", "passed", "failed", "skipped", "todo"]);
export type TestItemStatus = z.infer<typeof testItemStatusSchema>;

export const testFailureSchema = z.object({
  message: z.string(),
  expected: z.string().optional(),
  actual: z.string().optional(),
  stack: z.string().optional(),
  /** First stack location inside the test's file (or another workspace file). */
  location: z.object({ path: z.string(), line: z.number().int() }).optional(),
});
export type TestFailure = z.infer<typeof testFailureSchema>;

export const testExplorerItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["suite", "test"]),
  label: z.string(),
  /** Names from the outermost suite down to this item. */
  namePath: z.array(z.string()),
  path: z.string(),
  line: z.number().int(),
  parentId: z.string().optional(),
  status: testItemStatusSchema,
  durationMs: z.number().optional(),
  failure: testFailureSchema.optional(),
  /** Added from run results (not found by the source scan). */
  fromRunner: z.boolean().optional(),
});
export type TestExplorerItem = z.infer<typeof testExplorerItemSchema>;

export const testExplorerFileSchema = z.object({
  path: z.string(),
  status: testItemStatusSchema,
  items: z.array(testExplorerItemSchema),
});
export type TestExplorerFile = z.infer<typeof testExplorerFileSchema>;

export const testCoverageSchema = z.object({
  linesPct: z.number().min(0).max(100),
  branchesPct: z.number().min(0).max(100),
  functionsPct: z.number().min(0).max(100),
  coveredLines: z.number().int().min(0),
  totalLines: z.number().int().min(0),
});
export type TestCoverage = z.infer<typeof testCoverageSchema>;

export const testRunStateSchema = z.enum(["running", "passed", "failed", "cancelled", "error"]);
export type TestRunState = z.infer<typeof testRunStateSchema>;

export const testRunSnapshotSchema = z.object({
  id: z.string(),
  state: testRunStateSchema,
  startedAt: z.number(),
  endedAt: z.number().optional(),
  passed: z.number().int(),
  failed: z.number().int(),
  skipped: z.number().int(),
  coverage: testCoverageSchema.optional(),
  output: z.string(),
  message: z.string().optional(),
  command: z.string(),
});
export type TestRunSnapshot = z.infer<typeof testRunSnapshotSchema>;

export const testExplorerSnapshotSchema = z.object({
  workspaceKey: debugWorkspaceKeySchema,
  discovery: z.enum(["idle", "scanning", "done", "error"]),
  discoveryMessage: z.string().optional(),
  runner: z.object({ available: z.boolean(), description: z.string() }),
  files: z.array(testExplorerFileSchema),
  run: testRunSnapshotSchema.nullable(),
});
export type TestExplorerSnapshot = z.infer<typeof testExplorerSnapshotSchema>;

export const testRunRequestSchema = z.object({
  workspace: debugWorkspaceSchema,
  itemIds: z.array(z.string().max(8192)).max(2_000).optional(),
  /** Whole files, by absolute path. */
  files: z.array(pathText).max(2_000).optional(),
  coverage: z.boolean().optional(),
});
export type TestRunRequest = z.infer<typeof testRunRequestSchema>;

export const testCancelRequestSchema = z.object({ workspace: debugWorkspaceSchema, runId: z.string().min(1).max(128) });

export const testScaffoldRequestSchema = z.object({ workspace: debugWorkspaceSchema, path: pathText });
export const testScaffoldResultSchema = z.object({ testPath: z.string(), created: z.boolean(), added: z.array(z.string()) });
export type TestScaffoldResult = z.infer<typeof testScaffoldResultSchema>;

export const testDebugRequestSchema = z.object({ workspace: debugWorkspaceSchema, itemId: z.string().max(8192) });

/** Regex-escapes text for `--test-name-pattern`. */
export function escapeTestNamePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
}

/**
 * The `--test-name-pattern` of an item: node:test matches a nested test against its ancestors'
 * names joined by spaces. A suite's pattern also matches its tests.
 */
export function testNamePatternFor(namePath: readonly string[], kind: "suite" | "test"): string {
  const joined = namePath.map(escapeTestNamePattern).join(" ");
  return kind === "suite" ? `^${joined}(?: |$)` : `^${joined}$`;
}

// Workspace tasks and pipelines (specs/workspace-tasks.md) ----------------------------------------

export const workspaceTaskSourceSchema = z.enum(["npm", "make", "cargo"]);
export type WorkspaceTaskSource = z.infer<typeof workspaceTaskSourceSchema>;

export const workspaceTaskSchema = z.object({
  id: z.string().min(1).max(512),
  source: workspaceTaskSourceSchema,
  name: z.string().min(1).max(256),
  /** The command as shown to the user (arguments joined by spaces). */
  command: z.string().max(1024),
  /** The script body for package.json scripts, shown as a hint. */
  detail: z.string().max(1024).optional(),
});
export type WorkspaceTask = z.infer<typeof workspaceTaskSchema>;

export const workspacePipelineSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
  stages: z.array(z.string().min(1).max(512)).min(1).max(20),
});
export type WorkspacePipeline = z.infer<typeof workspacePipelineSchema>;

export const pipelineStageStateSchema = z.enum(["pending", "running", "passed", "failed", "skipped", "cancelled"]);
export type PipelineStageState = z.infer<typeof pipelineStageStateSchema>;

export const pipelineRunSnapshotSchema = z.object({
  id: z.string(),
  pipelineId: z.string(),
  name: z.string(),
  state: z.enum(["running", "passed", "failed", "cancelled"]),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  message: z.string().optional(),
  stages: z.array(
    z.object({
      taskId: z.string(),
      label: z.string(),
      state: pipelineStageStateSchema,
      exitCode: z.number().int().optional(),
      durationMs: z.number().optional(),
      output: z.string(),
    }),
  ),
});
export type PipelineRunSnapshot = z.infer<typeof pipelineRunSnapshotSchema>;

export const shadowRunSnapshotSchema = z.object({
  id: z.string(),
  state: z.enum(["preparing", "running", "passed", "failed", "cancelled", "error"]),
  trigger: z.enum(["manual", "changes"]),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  head: z.string().optional(),
  changedFiles: z.number().int().optional(),
  /** What was not copied into the shadow copy (secret files, links, over the limit). */
  notCopied: z.string().optional(),
  message: z.string().optional(),
  checks: z.array(
    z.object({
      taskId: z.string(),
      label: z.string(),
      state: z.enum(["pending", "running", "passed", "failed", "timedOut", "cancelled"]),
      exitCode: z.number().int().optional(),
      durationMs: z.number().optional(),
      output: z.string(),
    }),
  ),
});
export type ShadowRunSnapshot = z.infer<typeof shadowRunSnapshotSchema>;

export const workspaceTasksSnapshotSchema = z.object({
  workspaceKey: debugWorkspaceKeySchema,
  discovery: z.enum(["idle", "scanning", "done", "error"]),
  message: z.string().optional(),
  tasks: z.array(workspaceTaskSchema),
  pipelines: z.array(workspacePipelineSchema),
  run: pipelineRunSnapshotSchema.nullable(),
  shadow: z.object({ checks: z.array(z.string()), auto: z.boolean(), run: shadowRunSnapshotSchema.nullable() }),
});

export const shadowChecksRequestSchema = z.object({
  workspace: debugWorkspaceSchema,
  checks: z.array(z.string().min(1).max(512)).max(6),
  auto: z.boolean(),
});
export type WorkspaceTasksSnapshot = z.infer<typeof workspaceTasksSnapshotSchema>;

export const workspaceTaskRequestSchema = z.object({ workspace: debugWorkspaceSchema, taskId: z.string().min(1).max(512) });
export const savePipelineRequestSchema = z.object({
  workspace: debugWorkspaceSchema,
  id: z.string().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(80),
  stages: z.array(z.string().min(1).max(512)).min(1).max(20),
});
export type SavePipelineRequest = z.infer<typeof savePipelineRequestSchema>;
export const pipelineIdRequestSchema = z.object({ workspace: debugWorkspaceSchema, id: z.string().min(1).max(64) });
export const pipelineRunIdRequestSchema = z.object({ workspace: debugWorkspaceSchema, runId: z.string().min(1).max(128) });
