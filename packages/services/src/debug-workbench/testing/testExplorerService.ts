/* oxlint-disable eslint(max-lines) -- The Test Explorer owner: discovery, runs, result mapping and cancellation together. */
// The Local Host's ITestExplorerService (specs/test-explorer.md). It owns each workspace's test tree
// and its one run; every status comes from a real `node --test` process and the Orvlet reporter.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { Emitter } from "@orvlet/rpc";
import { z } from "zod";
import {
  DEBUG_WORKBENCH_LIMITS,
  debugWorkspaceKey,
  debugWorkspaceKeySchema,
  debugWorkspaceRequestSchema,
  parseDebugWorkbenchRequest,
  testCancelRequestSchema,
  testDebugRequestSchema,
  testScaffoldRequestSchema,
  testNamePatternFor,
  testRunRequestSchema,
  type DebugWorkspace,
  type TestCoverage,
  type TestExplorerFile,
  type TestExplorerItem,
  type TestExplorerSnapshot,
  type TestFailure,
  type TestItemStatus,
  type TestRunRequest,
  type TestRunSnapshot,
} from "@orvlet/shared/debug-workbench";
import { testItemId } from "@orvlet/shared/test-explorer";
import { findNodeExecutable } from "../debugAdapters.js";
import type { ITestExplorerService } from "../debugWorkbench.js";
import type { DebugWorkbenchServiceImpl } from "../debugWorkbenchService.js";
import { spawnGroupProcess, TextRing, type GroupProcess } from "../processGroup.js";
import {
  assertMayRun,
  defaultWorkbenchEnvironment,
  isLocalWorkspace,
  LOCAL_ONLY_MESSAGE,
  resolveInsideWorkspace,
  type WorkbenchEnvironmentProvider,
  type WorkbenchTrustCheck,
} from "../workbenchPolicy.js";
import { scaffoldTests } from "./testScaffold.js";
import { NODE_TEST_REPORTER_SOURCE, REPORTER_FILE_NAME, REPORTER_LINE_MARKER } from "./nodeTestReporter.js";
import { discoverNodeTests, type DiscoveredFile } from "./testDiscovery.js";

const CANCEL_GRACE_MS = 2_000;
const PUBLISH_MS = 100;
const VERSION_PROBE_MS = 3_000;

interface Logger {
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface TestExplorerServiceOptions {
  dataRoot: () => string;
  env?: NodeJS.ProcessEnv;
  /** Replaces the extra directories searched for `node` (tests). */
  searchDirectories?: readonly string[];
  /** "Debug test" starts through the workbench's single debug owner. */
  debugWorkbench?: Pick<DebugWorkbenchServiceImpl, "launchValidated">;
  logger?: Logger;
  /** Folder trust gate (`isAutomationAllowed`); without it no test runs. */
  isFolderTrusted?: WorkbenchTrustCheck;
  /** Environment of the runner; default: the shell environment policy on `env`. */
  environment?: WorkbenchEnvironmentProvider;
}

interface RunState {
  snapshot: TestRunSnapshot;
  process: GroupProcess | null;
  cancelled: boolean;
  output: TextRing;
  reported: number;
  /** Maps a runner path (the real path) back to the workspace's spelling. */
  mapPath(path: string): string;
  /** The files this run started; reporter lines about other files are ignored. */
  files: ReadonlySet<string>;
}

interface WorkspaceTests {
  key: string;
  workspacePath: string | null;
  discovery: TestExplorerSnapshot["discovery"];
  discoveryMessage?: string;
  files: Map<string, TestExplorerItem[]>;
  run: RunState | null;
  emitter: Emitter<TestExplorerSnapshot>;
  publishTimer: ReturnType<typeof setTimeout> | null;
}

const reporterText = z.string().max(64 * 1024);
/** One reporter line (nodeTestReporter.ts); anything else is shown as output, never applied. */
const reporterLineSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("output"), text: reporterText.optional() }),
  z.object({
    kind: z.literal("coverage"),
    linesPct: z.number().optional(),
    branchesPct: z.number().optional(),
    functionsPct: z.number().optional(),
    coveredLines: z.number().optional(),
    totalLines: z.number().optional(),
  }),
  z.object({
    kind: z.enum(["start", "pass", "fail"]),
    file: z.string().min(1).max(4096),
    line: z.number().int().optional(),
    namePath: z.array(z.string().max(4096)).min(1).max(64),
    suite: z.boolean().optional(),
    durationMs: z.number().optional(),
    skip: z.boolean().optional(),
    todo: z.boolean().optional(),
    failure: z
      .object({
        message: reporterText.optional(),
        expected: reporterText.optional(),
        actual: reporterText.optional(),
        stack: reporterText.optional(),
        failureType: z.string().max(64).optional(),
      })
      .optional(),
  }),
]);
type ReporterLine = z.infer<typeof reporterLineSchema>;

const PENDING_LINE_LIMIT = 64 * 1024;
// eslint-disable-next-line no-control-regex -- terminal control sequences are what this removes.
const CONTROL_SEQUENCES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]|[\u0000-\u0008\u000b-\u001f\u007f]/gu;

/** Output shown in the pane: no terminal control sequences (colors, titles, cursor moves). */
export function displayOutput(text: string): string {
  return text.replace(CONTROL_SEQUENCES, "");
}

function cut(text: string | undefined, limit: number): string | undefined {
  if (text === undefined) return undefined;
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function clampPct(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

/** First `path:line` of a stack inside `preferred`, else inside the workspace. */
export function failureLocation(stack: string | undefined, preferred: string, workspacePath: string): { path: string; line: number } | undefined {
  if (!stack) return undefined;
  const locations: Array<{ path: string; line: number }> = [];
  for (const match of stack.matchAll(/(?:file:\/\/)?(\/[^\s():]+):(\d+):\d+/gu)) {
    locations.push({ path: decodeURIComponent(match[1]!), line: Number(match[2]) });
  }
  return (
    locations.find((location) => location.path === preferred) ??
    locations.find((location) => !relative(workspacePath, location.path).startsWith("..") && !location.path.includes("/node_modules/"))
  );
}

function deriveStatus(statuses: readonly TestItemStatus[]): TestItemStatus {
  if (statuses.length === 0) return "idle";
  if (statuses.includes("running")) return "running";
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("queued")) return "queued";
  if (statuses.every((status) => status === "skipped" || status === "todo")) return statuses.includes("todo") ? "todo" : "skipped";
  if (statuses.includes("passed")) return statuses.includes("idle") ? "idle" : "passed";
  return "idle";
}

/**
 * The runner's environment: the Host's, with NODE_ENV=test when unset and without the variable
 * node:test sets for its own children (inherited, it makes the runner skip every file).
 */
export function runnerEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env, NODE_ENV: env.NODE_ENV ?? "test", NO_COLOR: "1", FORCE_COLOR: "0" };
  delete result.NODE_TEST_CONTEXT;
  return result;
}

export interface TestExplorerServiceImpl extends ITestExplorerService {
  /** Host shutdown: ends every session or run (the watchdog covers a Host that dies first). */
  disposeAll(): void;
  disposeAllAndWait(): Promise<void>;
}

export function createTestExplorerService(options: TestExplorerServiceOptions): TestExplorerServiceImpl {
  const env = options.env ?? process.env;
  const environmentFor = options.environment ?? defaultWorkbenchEnvironment(env);
  const workspaces = new Map<string, WorkspaceTests>();
  let runtime: Promise<{ node: string | undefined; major: number | undefined }> | null = null;

  const findRuntime = () => {
    runtime ??= (async () => {
      const node = await findNodeExecutable(env, options.searchDirectories);
      if (!node) return { node: undefined, major: undefined };
      const version = await new Promise<string>((resolve) => {
        execFile(node, ["--version"], { timeout: VERSION_PROBE_MS, env, windowsHide: true }, (_error, stdout) => resolve(String(stdout ?? "").trim()));
      });
      const major = Number(/^v(\d+)\./u.exec(version)?.[1]);
      return { node, major: Number.isFinite(major) ? major : undefined };
    })();
    return runtime;
  };

  const hasTsx = async (workspacePath: string) => {
    try {
      await access(join(workspacePath, "node_modules", "tsx", "package.json"));
      return true;
    } catch {
      return false;
    }
  };

  const stateFor = (key: string): WorkspaceTests => {
    let state = workspaces.get(key);
    if (!state) {
      state = { key, workspacePath: null, discovery: "idle", files: new Map(), run: null, emitter: new Emitter(), publishTimer: null };
      workspaces.set(key, state);
    }
    return state;
  };

  const workspaceState = (workspace: DebugWorkspace) => {
    const state = stateFor(debugWorkspaceKey(workspace));
    state.workspacePath = workspace.workspacePath;
    return state;
  };

  const runnerInfo = async (state: WorkspaceTests): Promise<TestExplorerSnapshot["runner"]> => {
    const { node, major } = await findRuntime();
    if (!node) return { available: false, description: "Node.js was not found on this Mac, so node:test tests cannot run." };
    const tsx = state.workspacePath ? await hasTsx(state.workspacePath) : false;
    return { available: true, description: `node:test${tsx ? " with tsx" : ""} (Node ${major ?? "?"})` };
  };

  const snapshot = async (state: WorkspaceTests): Promise<TestExplorerSnapshot> => {
    const files: TestExplorerFile[] = [...state.files].map(([path, items]) => {
      const withSuites = items.map((item) => {
        if (item.kind !== "suite") return item;
        const children = items.filter((candidate) => candidate.id !== item.id && candidate.id.startsWith(`${item.id} › `));
        const status = children.length > 0 ? deriveStatus(children.map((child) => child.status)) : item.status;
        return { ...item, status: item.status === "failed" ? "failed" : status };
      });
      return { path, status: deriveStatus(withSuites.filter((item) => item.kind === "test").map((item) => item.status)), items: withSuites };
    });
    return {
      workspaceKey: state.key,
      discovery: state.discovery,
      ...(state.discoveryMessage ? { discoveryMessage: state.discoveryMessage } : {}),
      runner: await runnerInfo(state),
      files,
      run: state.run ? { ...state.run.snapshot, output: state.run.output.toString() } : null,
    };
  };

  const publishNow = (state: WorkspaceTests) => {
    if (state.publishTimer) {
      clearTimeout(state.publishTimer);
      state.publishTimer = null;
    }
    void snapshot(state).then((value) => state.emitter.fire(value));
  };

  const publishSoon = (state: WorkspaceTests) => {
    if (state.publishTimer) return;
    state.publishTimer = setTimeout(() => publishNow(state), PUBLISH_MS);
    state.publishTimer.unref?.();
  };

  const findItem = (state: WorkspaceTests, id: string): TestExplorerItem | undefined => {
    for (const items of state.files.values()) {
      const item = items.find((candidate) => candidate.id === id);
      if (item) return item;
    }
    return undefined;
  };

  const ensureReporter = async (): Promise<string> => {
    const directory = join(options.dataRoot(), "debug-workbench");
    const path = join(directory, REPORTER_FILE_NAME);
    const current = await readFile(path, "utf8").catch(() => null);
    if (current !== NODE_TEST_REPORTER_SOURCE) {
      await mkdir(directory, { recursive: true });
      await writeFile(path, NODE_TEST_REPORTER_SOURCE, "utf8");
    }
    return path;
  };

  const applyLine = (state: WorkspaceTests, run: RunState, line: ReporterLine) => {
    if (line.kind === "output") {
      if (line.text) run.output.append(displayOutput(line.text));
      return;
    }
    if (line.kind === "coverage") {
      const coverage: TestCoverage = {
        linesPct: clampPct(line.linesPct),
        branchesPct: clampPct(line.branchesPct),
        functionsPct: clampPct(line.functionsPct),
        coveredLines: Math.max(0, Math.trunc(line.coveredLines ?? 0)),
        totalLines: Math.max(0, Math.trunc(line.totalLines ?? 0)),
      };
      run.snapshot.coverage = coverage;
      return;
    }
    if (!line.file || !Array.isArray(line.namePath) || line.namePath.length === 0) return;
    line.file = run.mapPath(line.file);
    // Results count only for the files this run started.
    if (!run.files.has(line.file)) return;
    const namePath = line.namePath.map(String);
    const id = testItemId(line.file, namePath);
    let items = state.files.get(line.file);
    if (!items) {
      items = [];
      state.files.set(line.file, items);
    }
    let item = items.find((candidate) => candidate.id === id);
    if (!item) {
      if (items.length >= DEBUG_WORKBENCH_LIMITS.testItemsPerWorkspace) return;
      const parentId = namePath.length > 1 ? testItemId(line.file, namePath.slice(0, -1)) : undefined;
      item = {
        id,
        kind: line.suite ? "suite" : "test",
        label: namePath[namePath.length - 1]!,
        namePath,
        path: line.file,
        line: typeof line.line === "number" ? line.line : 1,
        ...(parentId && items.some((candidate) => candidate.id === parentId) ? { parentId } : {}),
        status: "idle",
        fromRunner: true,
      };
      items.push(item);
    }
    if (line.kind === "start") {
      item.status = "running";
      delete item.failure;
      return;
    }
    if (line.suite && item.kind === "test") item.kind = "suite";
    if (typeof line.durationMs === "number") item.durationMs = line.durationMs;
    run.reported += 1;
    if (line.kind === "pass") {
      item.status = line.todo ? "todo" : line.skip ? "skipped" : "passed";
      delete item.failure;
      if (!line.suite) {
        if (item.status === "passed") run.snapshot.passed += 1;
        else run.snapshot.skipped += 1;
      }
      return;
    }
    item.status = line.todo ? "todo" : "failed";
    // A suite that failed only because of its tests needs no message of its own.
    if (line.failure && line.failure.failureType !== "subtestsFailed") {
      const stack = cut(line.failure.stack, DEBUG_WORKBENCH_LIMITS.stackChars)?.replace(/(?:file:\/\/)?(\/[^\s():]+)(?=:\d+:\d+)/gu, (match, path: string) =>
        run.mapPath(decodeURIComponent(path)) === decodeURIComponent(path) ? match : run.mapPath(decodeURIComponent(path)),
      );
      const location = state.workspacePath ? failureLocation(stack, line.file, state.workspacePath) : undefined;
      const failure: TestFailure = {
        message: cut(line.failure.message ?? "Test failed", DEBUG_WORKBENCH_LIMITS.failureTextChars) ?? "Test failed",
        ...(line.failure.expected !== undefined ? { expected: cut(line.failure.expected, DEBUG_WORKBENCH_LIMITS.failureTextChars)! } : {}),
        ...(line.failure.actual !== undefined ? { actual: cut(line.failure.actual, DEBUG_WORKBENCH_LIMITS.failureTextChars)! } : {}),
        ...(stack ? { stack } : {}),
        ...(location ? { location } : {}),
      };
      item.failure = failure;
    }
    if (!line.suite && !line.todo) run.snapshot.failed += 1;
  };

  /** Files and name patterns of a request (specs/test-explorer.md, "Runs"). */
  const selection = (state: WorkspaceTests, request: TestRunRequest): { files: string[]; patterns: string[]; targets: TestExplorerItem[] } => {
    if (request.itemIds && request.itemIds.length > 0) {
      const files = new Set<string>();
      const patterns: string[] = [];
      const targets: TestExplorerItem[] = [];
      for (const id of request.itemIds) {
        const item = findItem(state, id);
        if (!item) throw new Error("A selected test is no longer in the list. Refresh the tests and try again.");
        files.add(item.path);
        patterns.push(testNamePatternFor(item.namePath, item.kind));
        targets.push(...(state.files.get(item.path) ?? []).filter((candidate) => candidate.id === item.id || candidate.id.startsWith(`${item.id} › `)));
      }
      return { files: [...files], patterns, targets };
    }
    const files = request.files && request.files.length > 0 ? request.files : [...state.files.keys()];
    for (const file of files) if (!state.files.has(file)) throw new Error("A selected file is not a discovered test file.");
    return { files, patterns: [], targets: files.flatMap((file) => state.files.get(file) ?? []) };
  };

  const discover = async (state: WorkspaceTests) => {
    if (!state.workspacePath) return;
    state.discovery = "scanning";
    delete state.discoveryMessage;
    publishNow(state);
    try {
      const result = await discoverNodeTests(state.workspacePath);
      const previous = state.files;
      state.files = new Map(
        result.files.map((file: DiscoveredFile) => {
          // Keep the last run's results for items that are still there.
          const old = new Map((previous.get(file.path) ?? []).map((item) => [item.id, item]));
          return [
            file.path,
            file.items.map((item) => {
              const known = old.get(item.id);
              return known ? { ...item, status: known.status, ...(known.durationMs !== undefined ? { durationMs: known.durationMs } : {}), ...(known.failure ? { failure: known.failure } : {}) } : item;
            }),
          ];
        }),
      );
      state.discovery = "done";
      if (result.truncated) state.discoveryMessage = result.truncated;
      else if (result.files.length === 0) {
        state.discoveryMessage = "No node:test tests were found. Test files are *.test.*, *-test.*, *_test.*, test-*.*, test.* or files in a test folder that import node:test.";
      }
    } catch (error) {
      state.discovery = "error";
      state.discoveryMessage = error instanceof Error ? error.message : String(error);
    }
    publishNow(state);
  };

  const service: TestExplorerServiceImpl = {
    onDynamicState(workspaceKey) {
      const key = debugWorkspaceKeySchema.safeParse(workspaceKey).success ? workspaceKey : "";
      return (listener) => {
        const state = stateFor(key);
        void snapshot(state).then(listener);
        return state.emitter.event(listener);
      };
    },
    async getState(request) {
      const parsed = parseDebugWorkbenchRequest(debugWorkspaceRequestSchema, request, "workspace request");
      return snapshot(workspaceState(parsed.workspace));
    },
    async discover(request) {
      const parsed = parseDebugWorkbenchRequest(debugWorkspaceRequestSchema, request, "workspace request");
      await discover(workspaceState(parsed.workspace));
    },
    async run(request) {
      const parsed = parseDebugWorkbenchRequest(testRunRequestSchema, request, "test run request");
      const state = workspaceState(parsed.workspace);
      if (state.run?.snapshot.state === "running") throw new Error("A test run is already in progress.");
      // Tests are project code (specs/test-explorer.md, "Runner").
      await assertMayRun(parsed.workspace, options.isFolderTrusted);
      if (state.files.size === 0) await discover(state);
      const { node } = await findRuntime();
      if (!node) throw new Error("Node.js was not found on this Mac, so node:test tests cannot run.");
      const { files, patterns, targets } = selection(state, parsed);
      if (files.length === 0) throw new Error("There are no tests to run.");
      const workspacePath = parsed.workspace.workspacePath;
      const realRoot = await realpath(workspacePath).catch(() => workspacePath);
      const mapPath = (path: string) => {
        const inside = relative(realRoot, path);
        return realRoot !== workspacePath && !inside.startsWith("..") && !isAbsolute(inside) ? join(workspacePath, inside) : path;
      };
      const reporter = await ensureReporter();
      const tsx = await hasTsx(workspacePath);
      const args = [
        ...(tsx ? ["--import", "tsx"] : []),
        "--test",
        `--test-reporter=${reporter}`,
        "--test-reporter-destination=stdout",
        ...patterns.map((pattern) => `--test-name-pattern=${pattern}`),
        ...(parsed.coverage ? ["--experimental-test-coverage"] : []),
        ...files,
      ];
      const runId = randomUUID();
      const command = ["node", ...(tsx ? ["--import", "tsx"] : []), "--test", ...patterns.map((pattern) => `--test-name-pattern=${JSON.stringify(pattern)}`), ...(parsed.coverage ? ["--experimental-test-coverage"] : []), ...files.map((file) => relative(workspacePath, file) || file)].join(" ");
      const run: RunState = {
        snapshot: { id: runId, state: "running", startedAt: Date.now(), passed: 0, failed: 0, skipped: 0, output: "", command },
        process: null,
        cancelled: false,
        output: new TextRing(DEBUG_WORKBENCH_LIMITS.outputRingChars),
        reported: 0,
        mapPath,
        files: new Set(files),
      };
      state.run = run;
      for (const item of targets) {
        item.status = "queued";
        delete item.failure;
        delete item.durationMs;
      }
      publishNow(state);
      options.logger?.info("Test run starting", { workspaceKey: state.key, files: files.length, coverage: parsed.coverage === true });
      const handle = spawnGroupProcess(node, args, {
        cwd: workspacePath,
        env: runnerEnvironment(await environmentFor(parsed.workspace)),
        stdin: "ignore",
      });
      run.process = handle;
      let pending = "";
      handle.child.stdout?.on("data", (chunk: Buffer) => {
        pending += chunk.toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        // A line without a newline never grows past the limit (it is shown and dropped).
        if (pending.length > PENDING_LINE_LIMIT) {
          run.output.append(`${displayOutput(pending.slice(0, PENDING_LINE_LIMIT))}…\n`);
          pending = "";
        }
        for (const text of lines) {
          const markerAt = text.indexOf(REPORTER_LINE_MARKER);
          if (markerAt === -1) {
            run.output.append(`${displayOutput(text)}\n`);
            continue;
          }
          if (markerAt > 0) run.output.append(`${displayOutput(text.slice(0, markerAt))}\n`);
          let parsedLine: ReporterLine | null = null;
          try {
            const result = reporterLineSchema.safeParse(JSON.parse(text.slice(markerAt + REPORTER_LINE_MARKER.length)));
            parsedLine = result.success ? result.data : null;
          } catch {
            parsedLine = null;
          }
          if (parsedLine) applyLine(state, run, parsedLine);
          else run.output.append(`${displayOutput(text)}\n`);
        }
        publishSoon(state);
      });
      handle.child.stderr?.on("data", (chunk: Buffer) => {
        run.output.append(displayOutput(chunk.toString("utf8")));
        publishSoon(state);
      });
      void handle.exited.then(({ code, signal }) => {
        // Anything the tests left running in the runner's group ends with the run.
        void handle.terminate(0);
        if (pending) run.output.append(displayOutput(pending.slice(0, PENDING_LINE_LIMIT)));
        for (const item of targets) if (item.status === "queued" || item.status === "running") item.status = "idle";
        const snapshotValue = run.snapshot;
        snapshotValue.endedAt = Date.now();
        if (run.cancelled) {
          snapshotValue.state = "cancelled";
          snapshotValue.message = "The run was cancelled.";
        } else if (run.reported === 0) {
          snapshotValue.state = "error";
          const tail = run.output.toString().trim().split("\n").slice(-3).join(" ");
          snapshotValue.message = `The test runner ${signal ? `was ended by ${signal}` : `exited with code ${code ?? "unknown"}`} without reporting any test result.${tail ? ` ${tail}` : ""}`;
        } else if (snapshotValue.failed > 0 || code !== 0) {
          snapshotValue.state = "failed";
          if (snapshotValue.failed === 0) snapshotValue.message = `The test runner exited with code ${code ?? "unknown"}.`;
        } else {
          snapshotValue.state = "passed";
        }
        run.process = null;
        options.logger?.info("Test run finished", { workspaceKey: state.key, state: snapshotValue.state });
        publishNow(state);
      });
      return { runId };
    },
    async cancel(request) {
      const parsed = parseDebugWorkbenchRequest(testCancelRequestSchema, request, "cancel request");
      const state = workspaceState(parsed.workspace);
      const run = state.run;
      if (!run || run.snapshot.id !== parsed.runId || !run.process) return;
      run.cancelled = true;
      await run.process.terminate(CANCEL_GRACE_MS);
    },
    async scaffold(request) {
      const parsed = parseDebugWorkbenchRequest(testScaffoldRequestSchema, request, "scaffold request");
      if (!isLocalWorkspace(parsed.workspace)) throw new Error(LOCAL_ONLY_MESSAGE);
      const source = await resolveInsideWorkspace(parsed.workspace.workspacePath, parsed.path, "source file");
      const result = await scaffoldTests(source);
      options.logger?.info("Test scaffold written", { created: result.created, functions: result.added.length });
      if (result.added.length > 0) void discover(workspaceState(parsed.workspace));
      return result;
    },
    async debug(request) {
      const parsed = parseDebugWorkbenchRequest(testDebugRequestSchema, request, "debug test request");
      const state = workspaceState(parsed.workspace);
      const item = findItem(state, parsed.itemId);
      if (!item) throw new Error("That test is no longer in the list. Refresh the tests and try again.");
      if (!options.debugWorkbench) throw new Error("Debugging is not available here.");
      await assertMayRun(parsed.workspace, options.isFolderTrusted);
      const { major } = await findRuntime();
      const isolation = major !== undefined && major < 23 ? "--experimental-test-isolation=none" : "--test-isolation=none";
      const tsx = await hasTsx(parsed.workspace.workspacePath);
      return options.debugWorkbench.launchValidated({
        workspace: parsed.workspace,
        program: item.path,
        adapter: "node",
        runtimeArgs: [...(tsx ? ["--import", "tsx"] : []), "--test", isolation, `--test-name-pattern=${testNamePatternFor(item.namePath, item.kind)}`],
        label: `Test: ${item.namePath.join(" › ")}`,
      });
    },
    disposeAll() {
      void service.disposeAllAndWait();
    },
    async disposeAllAndWait() {
      await Promise.all(
        [...workspaces.values()].map(async (state) => {
          if (state.run?.process) {
            state.run.cancelled = true;
            await state.run.process.terminate(500);
          }
          if (state.publishTimer) clearTimeout(state.publishTimer);
          state.emitter.dispose();
        }),
      );
    },
  };
  return service;
}
