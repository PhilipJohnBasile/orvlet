/**
 * The Father’s Process harness (Boundary A The host side + The sandbox process is prepared).
 *
 * Responsibility: Take one workflow The script (or already) lowered The functional body) run in the controlled sub-process, using NDJSON the bridge
 * The child’s process `__host.*` Called to one {@link WorkflowEngine} The engine finally returns {@link RunSettlement}.
 * This package **only** dependency `@orvlet/dynamic-workflow` and node
 * the interior — proof the entire pipeline app-free can run,
 * never import `@orvlet/core`/`@orvlet/contracts`/`@orvlet/bootstrap`/`@orvlet/adapters`.
 *
 * The time ( happy path):
 *
 *   parent                         child(vm)
 *     │  write <cwd>/.orvlet/workflow-runs/<runId>.mjs (payload: lowered+args The embedded)
 *     │  spawn(node <entry>)
 *     │──────────────────────────▶│  build __host in context
 *     │◀── create-actor(local#1) ──│  createActor Synchronizing back local#1
 *     │  map local#1 → ActorId     │
 *     │◀── request ask(local#1) ───│  await __host.ask(...)
 *     │  engine.ask → driver.startAsk … settle
 *     │── response(value) ────────▶│  resolve
 *     │◀────── complete(ok,value) ──│  The script return
 *     │  engine.complete(value) → settled=completed
 *
 * failed/cancelled by: run The decision is the engine owned. end failure (screenplay mistake) error-complete, The child’s process collapses/Not zero out,
 * The wall clock, the child’s process JSON Analysis of Failure `engine.fail(error)`(The settlement failed + journal failure_json);
 * abort The signal is unique"Really cancelled", to be `engine.stop(initiator)`(The settlement stopped; `signal.reason` for
 * `"model"` The master agent TaskStop, `"interrupted"` The host App Stop holding what you have run, The engine itself (the engine itself) run Class Failure
 * (reportCap/inputHash/unknownActor)The same engine.settled and out. harness on the side first-wins
 * finalize The process of cleaning (cleaning) timer, Closed stdin, kill child), Not self-conducting accounting.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import {
  lowerWorkflowScript,
  WorkflowEngine,
  WorkflowError,
  type ActorId,
  type AskSpec,
  type Caps,
  type ImportedRunCache,
  type RunSettlement,
  type ValidateFn,
  type WorkflowDriver,
  type WorkflowReportSink,
} from "@orvlet/dynamic-workflow";
import { type ChildMessage, type ChildPayload, type ResponseMessage } from "./protocol.js";
import { renderChildEntry } from "./child-source.js";
import { writeChildEntryFile, type HarnessWarning } from "./child-entry-file.js";

/** driver The factory: harness first built sink (The engine to the upward reward side), delivered to the factory driver, Again with that driver Building the engine. */
export type DriverFactory = (sink: WorkflowReportSink) => WorkflowDriver;

/**
 * {@link runWorkflowScript} executes from `scriptText` or `lowered` (the first takes priority;
 * both give the same form of "compile once") — callers can compile `lowered` themselves, while the author wrote
 * `scriptText` and submitted it to the box.
 *
 * **harness never checks that the pair is good**: it cannot test (judge) whether `lowered` is truly the
 * downward of `scriptText`; that would mean running the compilation again, defeating the time "compile once" is meant to save
 * — combined with a stock `script_text` that will not match the code actually executed, against the resume criteria —
 * that confidence belongs to the caller.
 */
export interface RunWorkflowOptions {
  /**
   * The author wrote workflow Screenshot source code, two uses:
   * 1. `lowered` The absence of harness lower It is received by the executive body;
   * 2. **Always**as run The data falls `dwf_run.script_text`(resume The reference is the original author,
   *    not lowered The functional body).
   */
  scriptText?: string;
  /**
   * already lowered of async Function body (free identifier only)
   * `__host`). Turn around the compiler and feed the sandbox directly —
   * Safety test using it to feed the hand lowered The body ( vm The contract itself is the tested object), compiled a single path using it
   * deliver the product that is collected. give priority to the `scriptText` as an executive body.
   */
  lowered?: string;
  runId?: string;
  /** driver The factory (see {@link DriverFactory}). driver with self journal and emit. */
  makeDriver: DriverFactory;
  caps: Caps;
  /** Every one ask static specifications of the site. **It must cover each
   * script ask the site** — the engine puts the absence as a link error
   * hard failure. */
  askSpecs: ReadonlyMap<string, AskSpec>;
  /** Injected schema The engine (no engine) import schema to be implemented). */
  validate: ValidateFn;
  /** External cancellation signal: stop flying ask and kill the child process, run The settlement cancelled. */
  signal?: AbortSignal;
  /** The hour of the hour ( ms): to a point kill the child process, run The settlement failed. Lack of unlimited. */
  timeoutMs?: number;
  /** The limit of the process ( MB), Shoted by `--max-old-space-size`. Lack of province 256. */
  maxOldSpaceSizeMb?: number;
  /**
   * The Child Process spawn Alternative forms of strategy: when given spawn `process.execPath [...argsPrefix, <entry path>]`,
   * **Not bringing anything Node CLI The flag**.
   *
   * There are reasons: SEA Single document binary system does not explain Node CLI Flag, missing path `--max-old-space-size` will be as
   * Normal token fall into CLI The Strict parseArgs therefore always reports an error and exits (each workflow run in SEA It failed below). SEA down
   * by bootstrap Enter the hidden command name as argsPrefix, The child’s process re-exec The second system and in parseArgs beforehand
   * `import()` Enter the file, modify it `start`.
   *
   * Cost: The upper limit is only by the input file itself `v8.setFlagsFromString` best-effort.
   */
  childSpawn?: { argsPrefix: readonly string[] };
  /**
   * Not fatal report (only one today: the input file cannot be written in the project) `.orvlet/`, Returns to OS The temporary catalogue).
   * harness is app-free No, no logger; bootstrap Give it to your own warn The Diary.
   */
  onWarning?: (warning: HarnessWarning) => void;
  /** Child Process Working Catalogue, Lack of Province process.cwd(); At the same time as run The data falls dwf_run.cwd. */
  cwd?: string;
  /**
   * run the data,**as originally**Transmitted `EngineConfig`(createRun Falled dwf_run). All of the choice, harness
   * No processing or guessing:`scriptHash` **Calculated by Callers**. harness If Hash"The text she sees", in
   * lowered the road to the shelf is lowered the hash of the function —
   * resume the exam will get a silent mistake
   * The original script goes above `scriptText`.
   */
  scriptHash?: string;
  parentSessionId?: string;
  /** run The exhibition name (the host list above label source). and `scriptText` along the way, harness Only to transfer. */
  name?: string;
  /**
   * This time run The real ( saved workflow The declaration parameters, which have been tested by the calling party and returned the default value).
   *
   * **Two to go**, This is the difference between it and the other metadata: both `EngineConfig` Falled `dwf_run.args_json`
   * (resume from there to the back, and from there to it spawn payload Injection sandbox becomes frozen `args` The whole. harness
   * Not processed, not processed — declaration and examination are on the
   * calling side (tools side) `{}`.
   */
  args?: Record<string, unknown>;
  /** Started run of CreateWorkflow The tool calls id (After reboot join/Notification of the point); verbatim Transmitted EngineConfig. */
  toolCallId?: string;
  /**
   * Repair of the course ( amend-resume)A pair of entries, equal to the rest of the metadata:**verbatim Transmitted EngineConfig**,
   * harness Not reading, not processing, not guessing.`resumedFrom` is falling `dwf_run.resumed_from` of lineage The indication,
   * `importedCache` It is the pure data cache table for the engine injected.
   *
   * and `scriptText`/`lowered` The same division of work:**The two are consistent with the calling party**. harness No judgment
   * Is this table really driven by that front? run It’s going to build it (it asks you to read it yourself) journal, The package is not stored).
   * Give in a table of no-righteousness, what you get is one that considers the answers of others as your own cache run. The building and the door run
   * service (bootstrap of dynamic-workflow-import.ts).
   */
  resumedFrom?: string;
  /**
   * Started run that round of point; verbatim Transmitted EngineConfig.
   * `subagentModel` With the line, the stage table with the car: Ben run The sub-agent rules picker The series
   * (`providerId/modelId[$reasoningLevel]`), harness not read, not
   * analyzed, not processed — it is zero SQL the land
   * live in `run-launched` In the event, the analysis and priority are on the host side ( bootstrap of workflow-actor-model.ts).
   * `phaseAlongside` and `phaseNames` Adjusted by location (the following point indicates the same table) and the same vehicle.
   */
  launch?: {
    inputId: string;
    phaseNames?: string[];
    subagentModel?: string;
    phaseAlongside?: number[][];
  };
  importedCache?: ImportedRunCache;
  /**
   * Building run usage baseline then (predecessor run of `spentTokens`); Similar to the rest of the data:**verbatim Transmitted
   * EngineConfig**, harness Not to read, not to process. read the front line occurs run service.
   */
  inheritedTokens?: number;
}

const DEFAULT_MAX_OLD_SPACE_MB = 256;
const STDERR_LIMIT = 64 * 1024;

/**
 * Running one workflow Screenshots to the end. Return to the engine {@link RunSettlement}.
 * Failed first-class citizen, but divided into two categories: scripture mistake is scripture error,
 * to one `{status:"errored", error}`; The process cannot start / collapse / The Wall Clock / The contract damage is the host side failure,
 * It is likely to be good to run back `{status:"stopped", reason:"interrupted", error}`(can resume).
 * Both of them are never silent.
 */
export async function runWorkflowScript(options: RunWorkflowOptions): Promise<RunSettlement> {
  const lowered = resolveLowered(options);
  const runId = options.runId ?? "run";

  // sink late connected: the engine is driver after building, but driver
  // needed sink the reward — with the transmission agent to break the ring
  // dependence.
  let engine!: WorkflowEngine;
  const sink: WorkflowReportSink = {
    askSubmitAttempted: (instance, payload) => engine.askSubmitAttempted(instance, payload),
    askTurnEnded: (instance, finalText) => engine.askTurnEnded(instance, finalText),
    askProgress: (instance, progress) => engine.askProgress(instance, progress),
    askStats: (instance, stats) => engine.askStats(instance, stats),
    askFailed: (instance, error) => engine.askFailed(instance, error),
    // Confirmation Model Side Error → The whole run Stop and just send back.
    stopRun: (error) => engine.stopRun(error),
    // Three purely observations of adaptation and run The level stagnation observation, as well as just re-selling.
    askWaiting: (instance, info) => engine.askWaiting(instance, info),
    askExecuting: (instance) => engine.askExecuting(instance),
    // The only observation that will allow the engine to make decisions (input to cache) is also just re-selling.
    askMutating: (instance) => engine.askMutating(instance),
    concurrencyChanged: (change) => engine.concurrencyChanged(change),
    runStalled: (info) => engine.runStalled(info),
  };
  const driver = options.makeDriver(sink);
  engine = new WorkflowEngine({
    runId,
    driver,
    caps: options.caps,
    askSpecs: options.askSpecs,
    validate: options.validate,
    // by data verbatim Transmission, absence of residence (not falling down) undefined The key). cwd The subprocesses are actually used
    // It is the same value, so it is also mentioned here process.cwd()
    // the bottom — the lost cwd it is run a real running catalogue.
    ...(options.scriptText === undefined ? {} : { scriptText: options.scriptText }),
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.args === undefined ? {} : { args: options.args }),
    ...(options.scriptHash === undefined ? {} : { scriptHash: options.scriptHash }),
    ...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
    ...(options.toolCallId === undefined ? {} : { toolCallId: options.toolCallId }),
    ...(options.resumedFrom === undefined ? {} : { resumedFrom: options.resumedFrom }),
    ...(options.launch === undefined ? {} : { launch: options.launch }),
    ...(options.importedCache === undefined ? {} : { importedCache: options.importedCache }),
    ...(options.inheritedTokens === undefined ? {} : { inheritedTokens: options.inheritedTokens }),
    cwd: options.cwd ?? process.cwd(),
  });

  const maxOldSpaceSizeMb = options.maxOldSpaceSizeMb ?? DEFAULT_MAX_OLD_SPACE_MB;
  const cwd = options.cwd ?? process.cwd();
  const payload: ChildPayload = {
    lowered,
    // It is only one time when it starts ( run It is constant during the life cycle).
    ...(options.args === undefined ? {} : { args: options.args }),
    // The upper limit payload Access to the document, only for argsPrefix Road service: there is no road Node The flag can be transmitted
    // The entrance documents can be made by yourself best-effort The absence of the routes enters into force by the true flag, and the input file sees the flag and goes through.
    maxOldSpaceSizeMb,
  };

  // payload But the order: Windows The order is up to the limit 32,767 The character, the whole lowered Screenshots to make a deal 18 KB
  // and `spawn ENAMETOOLONG`. write as the entry-point file,
  // argv There is only one path left, the length is not related to the scripture size.
  let child: ChildProcess;
  try {
    const entry = writeChildEntryFile({
      cwd,
      runId,
      source: renderChildEntry(payload, { runId }),
      ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
    });
    child = spawn(
      process.execPath,
      options.childSpawn === undefined
        ? [`--max-old-space-size=${maxOldSpaceSizeMb}`, entry.path]
        : [...options.childSpawn.argsPrefix, entry.path],
      {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        // The table end agent by Electron Helper to operate ( process.execPath The direction Helper), while CLI
        // When it starts, it will ELECTRON_RUN_AS_NODE from itself env sanitize Drop it. If you don’t bring it, the sub-process will be complete
        // Electron/Chromium application starts and is GPU initiation — the
        // silence never goes away run car is dead run-started.
        // pure Node of execPath This variable is ineffective, no side effects (with official-plugin-runtime.ts The processing).
        // Two items spawn Strategy should be brought: the table packaging can also go argsPrefix The path.
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      },
    );
  } catch (cause) {
    // Node Only take EACCES/EAGAIN/EMFILE/ENFILE/ENOENT transformed error
    // The event, the rest spawn The Failure ( ENAMETOOLONG, E2BIG…)**synchronized**. The engine has been built, journal has been
    // running lock; let the unusual out directly will turn away from the
    // engine settlement — the registration is final, journal but forever
    // running, The following resume_from being “ has not settled yet"The entrance file cannot be written (two directories are not written)
    // The same is the same. all is calculated by the engine stopped(interrupted): The host side fails resume.
    const message = cause instanceof Error ? cause.message : String(cause);
    engine.stop(
      "interrupted",
      new WorkflowError("Interrupted", `Could not start the workflow sandbox process: ${message}`, {
        cause,
      }),
    );
    return engine.settled;
  }

  return bridge({ child, engine, runId, signal: options.signal, timeoutMs: options.timeoutMs });
}

/** Analysis lowered The body: Priority `lowered`, otherwise lower `scriptText`(Dirty scripts go wrong, don’t start the subprocess). */
function resolveLowered(options: RunWorkflowOptions): string {
  if (options.lowered !== undefined) return options.lowered;
  if (options.scriptText === undefined) {
    throw new Error("runWorkflowScript: pass either scriptText or lowered");
  }
  const result = lowerWorkflowScript(options.scriptText);
  if (!result.ok || result.lowered === undefined) {
    const detail = result.diagnostics.map((d) => `${d.line}:${d.column} ${d.message}`).join("; ");
    throw new Error(
      `runWorkflowScript: the script failed compilation/analysis and is not run degraded: ${detail}`,
    );
  }
  return result.lowered.code;
}

interface BridgeDeps {
  child: ChildProcess;
  engine: WorkflowEngine;
  /** Only used abort The wrong text ("interrupted" Which one to be named run was closed). */
  runId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * NDJSON the bridge + The life cycle is shrinking. single-writer finalize: Whether from engine settlement, sub-process removal, overtime or
 * abort The first arriving, the first arriving and the next victory kill Processing and fulfilling results.
 */
function bridge(deps: BridgeDeps): Promise<RunSettlement> {
  const { child, engine, runId, signal, timeoutMs } = deps;

  // local#N (child-local handle)→ engine ActorId The screenshots; stdio FIFO + synchronous create-actor Processing of guarantees
  // Any handle quotes ask Before arrival, the show was ready.
  const actorMap = new Map<string, ActorId>();
  let stderr = "";
  let finalized = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: Interface | undefined;

  return new Promise<RunSettlement>((resolve) => {
    const finalize = (settlement: RunSettlement): void => {
      if (finalized) return;
      finalized = true;
      if (timer !== undefined) clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
      reader?.close();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      resolve(settlement);
    };

    // The End of Failure (Scripture Wrong) / The child’s process collapses / Super time / The agreement is damaged run Failure: Public Property to the Engine fail(),
    // by it first-wins the settlement, driver cancelled in flight ask,
    // journal and note failed + failure_json — run the judgment
    // The engine all, journal The results that the calling party sees are not broken. subprocess clear reasons finalize (by engine.settled)and responsible.
    const failRun = (error: WorkflowError): void => {
      if (finalized) return;
      engine.fail(error);
    };
    // Host side failure (sand box collapse) / Super time / The contract is damaged): stopped(interrupted), can resume.
    const interruptRun = (message: string, cause?: unknown): void => {
      if (finalized) return;
      engine.stop(
        "interrupted",
        new WorkflowError("Interrupted", message, cause === undefined ? undefined : { cause }),
      );
    };

    // abort is the only"Really cancelled": go to engine.stop(initiator), The settlement stopped. initiator by
    // `AbortController.abort(reason)` Come to: literally "model", amend The path
    // `{ superseded: newRunId }`(Following id for the same reason, literally "interrupted"(The host App
    // Closed, see the rest "user".
    function onAbort(): void {
      if (finalized) return;
      const reason: unknown = signal?.reason;
      const supersededBy = readSupersededBy(reason);
      if (supersededBy !== undefined) {
        engine.stop("superseded", undefined, supersededBy);
        return;
      }
      // The host stops what they own run (run service of close()). It’s not the user cancelled: with Interrupted Failure coding, with overtime /
      // The sandbox collapsed with the same family — stopped(interrupted)
      // can resume, while stopped(user) in UI to read
      // "The user has struck Stop.” error text indication run With the cause, the next activation time the detailed page according to it explains this line.
      if (reason === "interrupted") {
        engine.stop(
          "interrupted",
          new WorkflowError(
            "Interrupted",
            `dynamic workflow run ${runId} was interrupted: the owning session closed before the run settled`,
          ),
        );
        return;
      }
      engine.stop(reason === "model" ? "model" : "user");
    }

    // All of this is calculated ( complete / fail / stop / The engine inside cap Failure is all engine.settled to come out finalize.
    void engine.settled.then(finalize);

    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        interruptRun(
          `The workflow sandbox process exceeded its wall-clock timeout of ${timeoutMs}ms`,
        );
      }, timeoutMs);
      timer.unref?.();
    }

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = trimTail(stderr + chunk.toString("utf8"), STDERR_LIMIT);
    });
    // After the process of withdrawal may still be response to write: give stdin hanged error Hearing and avoiding EPIPE It is uncommon to be captured.
    child.stdin?.on("error", () => undefined);

    reader = createInterface({ input: child.stdout! });
    reader.on("line", (line) => {
      if (line.trim().length === 0) return;
      let message: ChildMessage;
      try {
        message = JSON.parse(line) as ChildMessage;
      } catch (cause) {
        // The child process JSON Damage: exposure rather than consumption.
        interruptRun(
          `The workflow sandbox process emitted a line that is not valid NDJSON: ${line}`,
          cause,
        );
        return;
      }
      handleChildMessage(message, { engine, actorMap, child, failRun });
    });

    child.on("error", (error) => {
      interruptRun(`Could not start the workflow sandbox process: ${error.message}`, error);
    });

    child.on("close", (code, sig) => {
      if (finalized) return;
      // The subprocesses are out but the engine is not discounted: collapse/Killed and No complete. using stderr The reason.
      const reason =
        stderr.trim().length > 0
          ? stderr.trim()
          : `The workflow sandbox process exited (code=${code}, signal=${sig}) before completing`;
      interruptRun(reason);
    });
  });
}

interface MessageDeps {
  engine: WorkflowEngine;
  actorMap: Map<string, ActorId>;
  child: ChildProcess;
  failRun: (error: WorkflowError) => void;
}

/** Distributing one child→parent The news. ask/world-read The bridge gets the engine and returns response (The latest budget). */
function handleChildMessage(message: ChildMessage, deps: MessageDeps): void {
  const { engine, actorMap, child, failRun } = deps;

  switch (message.kind) {
    case "create-actor": {
      // Synchronization: any reference to the handle ask The film was built ( stdio FIFO and the condition). createActor It is pure synchronization,
      // if run finalized will synchronize mistakes — not at this time
      // response the trail, after capturing run failure (more than harmless
      // end-to-end competition).
      try {
        const actorId = engine.createActor(
          message.siteId,
          message.name,
          message.persona as string | undefined,
        );
        actorMap.set(message.localId, actorId);
      } catch (cause) {
        failRun(
          cause instanceof WorkflowError
            ? cause
            : new WorkflowError("DriverError", `createActor failed at site ${message.siteId}`, {
                cause,
              }),
        );
      }
      return;
    }
    case "event":
      // Synchronized division, with log Conclusion: The Event Channel FIFO Order to report and declare-artifact All is weighted
      // (The Father’s Process journal It is the thing that comes, and one that hits the label report must be late than its declaration is deposited),
      // The outsourcing will allow the order to be reached and journal Order to disconnect.
      if (message.type === "report") {
        engine.report(message.siteId, message.item, message.artifactId);
      } else if (message.type === "declare-artifact") {
        engine.declareArtifact(message.siteId, message.op, message.args);
      } else if (message.type === "phase-entered") {
        engine.enterPhase(message.name);
      } else {
        engine.log(message.message);
      }
      return;
    case "complete":
      if (message.ok) {
        engine.complete(message.value);
      } else {
        // The script is wrong: run Failure (the error is clearly from the sandbox).
        const err = message.error;
        failRun(
          new WorkflowError("DriverError", err?.message ?? "The workflow script threw an error", {
            cause: err?.stack ?? err?.name,
          }),
        );
      }
      return;
    case "request":
      handleRequest(message, { engine, actorMap, child, failRun });
      return;
    default: {
      const _exhaustive: never = message;
      void _exhaustive;
    }
  }
}

/** The bridge has to be answered host Called by ( ask / world-read)to the engine, settle back back response. */
function handleRequest(
  message: Extract<ChildMessage, { kind: "request" }>,
  deps: MessageDeps,
): void {
  const { engine, actorMap, child } = deps;

  const respond = (ok: boolean, value: unknown, error?: WorkflowError): void => {
    const response: ResponseMessage = {
      kind: "response",
      id: message.id,
      ok,
      ...(ok ? { value } : { error: toWireError(error) }),
    };
    // The subprocess may have been withdrawn (annulled)/Failure end: Only when written, EPIPE Wait I/O This is the border ( run It is already in calculation).
    const stdin = child.stdin;
    if (stdin === null || !stdin.writable) return;
    stdin.write(`${JSON.stringify(response)}\n`, () => undefined);
  };

  let promise: Promise<unknown>;
  if (message.type === "ask") {
    const actorId = actorMap.get(message.actor ?? "");
    if (actorId === undefined) {
      // A disadvantage should not occur: FIFO and guaranteed) — to one
      // UnknownActor structured refusal, not silence.
      respond(
        false,
        undefined,
        new WorkflowError("UnknownActor", `Unknown subagent handle: ${message.actor}`),
      );
      return;
    }
    promise = engine.ask(message.siteId, actorId, message.instructions ?? "");
  } else if (message.type === "publish-artifact") {
    const op = message.artifactOp;
    if (op === undefined) {
      // Lack of op It is a link error ( lowering and fill it out).**No default value**: One is considered file Processed
      // markdown Published, the error will appear in a place far from the fault point. to the rest of the structurated refusal, the script is visible.
      respond(
        false,
        undefined,
        new WorkflowError(
          "DriverError",
          `publish-artifact request is missing artifactOp (site ${message.siteId})`,
        ),
      );
      return;
    }
    promise = engine.publishArtifact(message.siteId, op, message.args ?? []);
  } else {
    // op/args The engine is not visible: the engine is not op, Not a test number (it is driver The lack of responsibility args normalize to an empty array,
    // let driver The real-school exam rejected loudly, rather than quietly set a default value here.
    promise = engine.worldRead(message.siteId, message.op ?? "read", message.args ?? []);
  }

  promise.then(
    (value) => respond(true, value),
    (cause: unknown) => {
      const error =
        cause instanceof WorkflowError
          ? cause
          : new WorkflowError(
              "DriverError",
              cause instanceof Error ? cause.message : String(cause),
              { cause },
            );
      respond(false, undefined, error);
    },
  );
}

/** WorkflowError → The line form (reserved) code/violations/finalText, Screenshots for Sandbox try/catch Structured processing). */
function toWireError(error: WorkflowError | undefined): ResponseMessage["error"] {
  if (error === undefined) return { name: "Error", message: "unknown error" };
  const wire: NonNullable<ResponseMessage["error"]> = {
    name: error.name,
    message: error.message,
    code: error.code,
  };
  if (error.violations !== undefined) wire.violations = error.violations;
  if (error.finalText !== undefined) wire.finalText = error.finalText;
  return wire;
}

/** Keep the back of the string limit The content within the book ( stderr and cut off). */
function trimTail(value: string, limit: number): string {
  if (Buffer.byteLength(value, "utf8") <= limit) return value;
  return value.slice(-limit);
}

/** abort reason is `{ superseded: <runId> }` Remove the time id; The rest form returns undefined. */
function readSupersededBy(reason: unknown): string | undefined {
  if (typeof reason !== "object" || reason === null) return undefined;
  const value = (reason as { superseded?: unknown }).superseded;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
