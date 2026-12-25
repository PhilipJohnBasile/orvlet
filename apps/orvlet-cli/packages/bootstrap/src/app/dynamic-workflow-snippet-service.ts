// ============================================================
// Dynamic Workflow Snippet Service (DynamicWorkflowSnippetPort production implementation)
// ============================================================
// EvalWorkflowSnippet execution side: a scratch facade
// Compiled once → the same lowering / sandbox / world-read execution → in-memory journal → synchronized computation.
//
// Three non-changes:
//   1. **Same execution**. Compilation goes through createWorkflowProgram (the same scratch facade
//      FACADE_FILE_NAME injection — the facade identity is determined by the declaration file name; changing the name silently changes which site is collected;
//      world read goes to production executeWorldRead (the real file system / real git, production caps). The snippet's
//      Its reason for being is truth, and a second-hand "approximately" destroys exactly what it is meant to achieve.
//   2. **Complete instance**. InMemoryJournalStore, random runId, does not fall under dwf_* and does not enter the background task tracker.
//      Withdrawal meaning disappearance is a contract, not a defect.
//   3. **ask excluded at compile time**. The scratch facade has no agent(), so the driver's ask family of methods
//      is unreachable; they throw DriverError only as deep defense — if runtime ever reaches them it is a bug, a loud failure.

import { randomUUID } from "node:crypto";
import type {
  DynamicWorkflowSnippetEvalOptions,
  DynamicWorkflowSnippetEvalRequest,
  DynamicWorkflowSnippetEvalResult,
  DynamicWorkflowSnippetPort,
  ExecutionPort,
  FileSystemPort,
  Logger,
} from "@orvlet/contracts";
import {
  buildAskSpecs,
  collectDiagnostics,
  collectSites,
  collectWorldRunCommands,
  createWorkflowProgram,
  InMemoryJournalStore,
  lowerWorkflow,
  SNIPPET_FACADE_DTS,
  validate,
  WorkflowError,
  type Caps,
  type JsonSchema,
  type RunEvent,
  type ValidateFn,
  type WorkflowDriver,
} from "@orvlet/dynamic-workflow";
import { runWorkflowScript } from "@orvlet/dynamic-workflow-runtime";
import { dynamicWorkflowChildSpawn } from "./dynamic-workflow-run-launch.js";
import { resolveWorkflowConcurrencyCeiling } from "./workflow-concurrency-ceiling.js";
import { executeWorldRead, type WorldReadDeps } from "./workflow-world-read.js";

/** Logs contract (the contract is permanent) from @orvlet/contracts' eval-workflow-snippet.ts; kept here to avoid a reverse dependency on the tool layer. */
const MAX_LOGS = 100;
const MAX_LOG_CHARS = 2_048;
/** The upper level returns the top line. The harness is not counted toward artifact size (RunSettlement is the world). */
const MAX_ARTIFACT_BYTES = 256 * 1024;

const validateFn: ValidateFn = (schema, value) => validate(schema as JsonSchema, value);

interface DynamicWorkflowSnippetServiceDeps {
  /** files.glob / files.read / files.grep The falling file system port. */
  fileSystemPort: FileSystemPort;
  /** git.* world-read Falling subprocesses perform the port. */
  executionPort: ExecutionPort;
  logger?: Logger;
  /** Injection and infusion detection, for testing fixed (the floor must be 1, The dual nuclear machine parallelism-2 == 0). */
  availableParallelism?: () => number;
}

/** Created snippet Service – Return {@link DynamicWorkflowSnippetPort} The realization. */
export function createDynamicWorkflowSnippetService(
  deps: DynamicWorkflowSnippetServiceDeps,
): DynamicWorkflowSnippetPort {
  const caps = (): Caps => {
    return {
      // Upward to the world and run service / The governor is the same. snippet no ask, Not taking the controller.
      maxConcurrency: resolveWorkflowConcurrencyCeiling(deps.availableParallelism),
    };
  };

  return {
    async evalSnippet(
      request: DynamicWorkflowSnippetEvalRequest,
      options?: DynamicWorkflowSnippetEvalOptions,
    ): Promise<DynamicWorkflowSnippetEvalResult> {
      // Compiled once: one ts.Program At the same time, diagnosis, site tables and lowering (run service No change 2 of
      // snippet diagnostic belt TS1184 / index-access rewrite — the readability of the self-repair circuit and CreateWorkflow the same source.
      const workflow = createWorkflowProgram(request.code, { facadeDts: SNIPPET_FACADE_DTS });
      const diagnostics = collectDiagnostics(workflow.program);
      if (diagnostics.length > 0) {
        return { kind: "diagnostics", diagnostics };
      }

      const table = collectSites(workflow);
      // world.run: snippet This is the call office (precedent to send the real command run) gate The logic).
      // Not literally cmd the same diagnosis as the production (autorised side closed during the compilation period); order set to driver and reexamination.
      const worldRun = collectWorldRunCommands(workflow, table);
      if (worldRun.diagnostics.length > 0) {
        return { kind: "diagnostics", diagnostics: worldRun.diagnostics };
      }
      const lowered = lowerWorkflow(workflow, table);
      // scratch facade no agent(), It is not possible to have a site table ask The site; empty schema Recorded by JAN
      // buildAskSpecs Delivered empty askSpecs (The engine is absent spec Hard failure protection snippet It is natural.)
      const askSpecs = buildAskSpecs(table, {});

      const logs: string[] = [];
      let logsTruncated = false;
      const captureLog = (event: RunEvent): void => {
        if (event.type !== "log") return;
        if (logs.length >= MAX_LOGS) {
          logsTruncated = true;
          return;
        }
        const message = event.message;
        if (message.length > MAX_LOG_CHARS) {
          logs.push(message.slice(0, MAX_LOG_CHARS));
          logsTruncated = true;
          return;
        }
        logs.push(message);
      };

      const worldReadDeps: WorldReadDeps = {
        fileSystemPort: deps.fileSystemPort,
        executionPort: deps.executionPort,
        cwd: request.cwd,
        declaredRunCommands: new Set(worldRun.commands),
      };
      const runId = `dwfeval-${randomUUID()}`;
      const childSpawn = dynamicWorkflowChildSpawn();

      const settlement = await runWorkflowScript({
        askSpecs,
        caps: caps(),
        ...(childSpawn === undefined ? {} : { childSpawn }),
        cwd: request.cwd,
        lowered: lowered.code,
        makeDriver: () => createSnippetDriver(worldReadDeps, captureLog),
        // and run-launch The entrance file returns OS Leave one in the temporary list warn.
        onWarning: (warning) => {
          deps.logger?.warn?.("Dynamic workflow entry file fell back to the OS temp dir", {
            event: "dynamic_workflow.entry_file.fallback",
            module: "bootstrap.app",
            runId,
            ...warning,
          });
        },
        runId,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        timeoutMs: request.timeoutMs,
        validate: validateFn,
      });

      deps.logger?.debug?.("Dynamic workflow snippet settled", {
        event: "dynamic_workflow.snippet.settled",
        module: "bootstrap.app",
        runId,
        // The journal is below `status` Key is the general task word, run Three ends with another key.
        runStatus: settlement.status,
        traceId: request.trace.traceId,
      });

      if (settlement.status === "completed") {
        const oversize = artifactOversize(settlement.artifact);
        if (oversize !== undefined) {
          return {
            kind: "failed",
            error: {
              code: "ArtifactTooLarge",
              message:
                `The snippet's return value serializes to ${oversize} bytes, over the cap of ` +
                `${MAX_ARTIFACT_BYTES} bytes. Return a summary (a count, the first few items) and ` +
                `leave the full data to log() or to the real run.`,
            },
            logs,
            logsTruncated,
          };
        }
        return {
          kind: "completed",
          ...(settlement.artifact === undefined ? {} : { artifact: settlement.artifact }),
          logs,
          logsTruncated,
        };
      }

      if (settlement.status === "errored") {
        return {
          kind: "failed",
          error: { code: settlement.error.code, message: settlement.error.message },
          logs,
          logsTruncated,
        };
      }

      // stopped: the call is cancelled (abort signal) or sandbox failure. to the calling party to a percentage of structural failure — snippet
      // Without resume support, stopped runs follow the same next step as failed runs (edit and rerun).
      // With a failure stop (Sandbox collapsed) / The time reveals it code, Otherwise give Cancelled.
      return {
        kind: "failed",
        error:
          settlement.error === undefined
            ? { code: "Cancelled", message: "snippet evaluation was cancelled" }
            : { code: settlement.error.code, message: settlement.error.message },
        logs,
        logsTruncated,
      };
    },
  };
}

/** Return the value to the line-up excess when given byte numbers, otherwise undefined. The value has passed NDJSON The boundary is inevitable JSON-safe. */
function artifactOversize(artifact: unknown): number | undefined {
  if (artifact === undefined) return undefined;
  const bytes = Buffer.byteLength(JSON.stringify(artifact), "utf8");
  return bytes > MAX_ARTIFACT_BYTES ? bytes : undefined;
}

/**
 * snippet No Session driver: world read to the production execution, journal The memory is realized, ask Nations cannot
 * (scratch facade none agent()) — arriving on line bug, the structure DriverError a loud failure.
 */
function createSnippetDriver(
  worldReadDeps: WorldReadDeps,
  onEvent: (event: RunEvent) => void,
): WorkflowDriver {
  const askUnreachable = (member: string): WorkflowError =>
    new WorkflowError(
      "DriverError",
      `Snippet driver received ${member}, but the scratch facade has no agent(), so the ask ` +
        `path must be unreachable. This is a wiring bug.`,
    );
  return {
    createActorSession: () => Promise.reject(askUnreachable("createActorSession")),
    startAsk: () => {
      throw askUnreachable("startAsk");
    },
    respondToSubmit: () => {
      throw askUnreachable("respondToSubmit");
    },
    cancelAsk: () => {
      // Cancellation and cleaning of the end route (the engine is on the flight) ask cancelled broadcasting; snippet Not flying ask, Nothing can be done.
    },
    executeWorldRead: (op, args) => executeWorldRead(worldReadDeps, op, args),
    journal: new InMemoryJournalStore(),
    emit: onEvent,
  };
}
