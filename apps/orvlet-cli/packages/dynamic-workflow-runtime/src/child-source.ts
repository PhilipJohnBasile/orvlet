/**
 * Logic of the sandbox process. **One implementation, one entry file, two ways to start**:
 *   - {@link renderChildEntry} renders {@link childMain} via `toString()` together with the payload into a single
 *     self-contained ESM harness written to `<cwd>/.orvlet/workflow-runs/<runId>.mjs` (child-entry-file.ts);
 *   - Normal Node: `node --max-old-space-size=N <entry>`; the entry file finds itself as the process entry;
 *   - SEA single-file system: the CLI hidden command `__orvlet-dwf-child <entry>` `import()`s this file and
 *     invokes its exported `start(deps)`, injecting the CLI process's vm/readline/stdio (the SEA main procedure does not interpret Node CLI
 *     flags, nor the `--eval` path).
 *
 * The Windows command line is 32,767 characters,
 * `--eval CHILD_SOURCE -- <base64url payload>` would put the entire lowered source on the command line; the script
 * is only 18 KB and triggers `spawn ENAMETOOLONG`; on Windows even slightly long runs cannot start.
 *
 * Structure:
 *   - The outer realm ({@link childMain}) is normal Node code: it holds stdio, readline, vm and handles transport.
 *   - The execution unit is a **separate realm** built by `vm.createContext(...)`: it contains only ES intrinsics + the injected `__host`.
 *     A bare vm context has no `process`/`require`/`Buffer`/`fetch`; we only add `__host` with the forbidden operations.
 *
 * Cross-realm prevention of prototype leakage / prototype pollution: all values the script touches (Promise, JSON parse results from
 * the host, Error) are **context-internal** structures; outer and context
 * share only two cross-boundary values — a `__send(string)`
 * outer-layer function, and the entry line string (the string is a primitive, realm-free, so `Array.isArray`/`instanceof`/
 * the prototype chain are all context-native from the script's perspective, never reaching outer-realm intrinsics.
 *
 * Dynamic import: runFn uses `vm.runInContext` (script; no importModuleDynamically is provided at compile time),
 * so a runtime `import()` throws `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`. `eval`/`Function` connect to the same
 * context as a whole.
 *
 * ⚠ This file is a **handwritten mirror** of a line of protocol.ts: the entry file embeds childMain as a string and cannot import
 * protocol.ts. Changing one place requires synchronizing the other. {@link childMain} may only import **types** (erased at compile time),
 * never runtime packages or dependencies.
 */

import type { ChildPayload } from "./protocol.js";

/** The entire `node:vm` surface used by {@link childMain} (touching only
 * two functions) — this is the child process's vm contract. */
export interface ChildVmModule {
  createContext(sandbox: object, options?: { name?: string }): object;
  runInContext(code: string, sandbox: object, options?: { filename?: string }): unknown;
}

/** The `readline.Interface` surface used by {@link childMain}. */
export interface ChildReadlineInterface {
  on(event: "line", listener: (line: string) => void): unknown;
  close(): void;
}

/**
 * Host capabilities injected into {@link childMain}. **Both start methods each provide a real implementation**: the entry file opens from
 * `node:vm` / `node:readline` / `process`; for SEA, they come from the CLI process.
 */
export interface ChildMainDeps {
  vm: ChildVmModule;
  createInterface(options: { input: NodeJS.ReadableStream }): ChildReadlineInterface;
  /** The entry-point response to the parent process's stdin; holding it also lets the event loop stay alive. */
  stdin: NodeJS.ReadableStream;
  /** Where the station NDJSON goes; {@link childMain} replaces itself. */
  stdout: { write(chunk: string): unknown };
  /**
   * The payload for this run ({@link import("./protocol.js").ChildPayload}). The entry file uses JSON,
   * written and sent in — no more argv, no more base64.
   */
  payload: ChildPayload;
}

/**
 * The sandbox process **only** returns when the script ends and the promise resolves (complete has been issued, stdin is finished).
 *
 * Why this must be awaited: SEA runs the CLI in-process, and the CLI entry `run()` hangs a 1s
 * exit watchdog (shutdown.ts's `scheduleCliExitWatchdog`). The sandbox process only "returns from readline
 * synchronously"; when the watchdog fires, it forces the whole subprocess to exit. The entry file does not need this when it starts its promise
 * (the event loop empties naturally), but the two entries share one implementation, so childMain uniformly emits the end signal.
 *
 * ⚠ Containment limitations (loadability, not style). {@link renderChildEntry} relies on `childMain.toString()` taking this function
 * when **source code** is embedded, so the function body must be a standalone process with two rules:
 *   1. Only refer to parameters, language intrinsics and `Buffer`-like Node objects, **never refer to any linked module scope**
 *      (helpers and support functions, imports). The sandbox bootstrap is therefore inlined in the function body, not in a module-level constant.
 *   2. **All internal functions must be anonymous** — for the reason and
 *      pitfall noted in the function body regarding esbuild's
 *      `minify + keepNames` (they set a module-level `__name` helper on them).
 * Both requirements must be verified against the real/minified bundle; source-level tests alone cannot catch such regressions.
 */
export function childMain(deps: ChildMainDeps): Promise<void> {
  /**
   * The direct script that runs inside the vm context (pure JS, no backtick / ${}, so it is safe).
   * Defines `__host` (boundary shims), `__deliver` (consumes the station response), `__execute` (runs the lowered fn),
   * and the forbidden operations (Date.now / argless new Date() /
 * Math.random) — belt; the diagnostics are suspenders.
   */
  const BOOTSTRAP = String.raw`
"use strict";

var __nextLocal = 0;
var __nextReq = 0;
var __pending = new Map();

function __emit(obj) {
  __send(JSON.stringify(obj));
}

function __createActor(siteId, name, persona) {
  // synchronized child-local ♪ Handle and forget ♪ create-actor; The Father’s Process stdio FIFO in the following ask Finished the shooting.
  var localId = "local#" + (++__nextLocal);
  __emit({ kind: "create-actor", localId: localId, siteId: siteId, name: name, persona: persona });
  return localId;
}

function __ask(siteId, actor, instructions) {
  var id = "r" + (++__nextReq);
  return new Promise(function (resolve, reject) {
    __pending.set(id, { resolve: resolve, reject: reject });
    __emit({ kind: "request", id: id, type: "ask", siteId: siteId, actor: actor, instructions: instructions });
  });
}

function __worldRead(siteId, op, args) {
  // args is lowering Packing good location parameters; shim It is clear, not to see op, Not to be examined ( driver).
  var id = "r" + (++__nextReq);
  return new Promise(function (resolve, reject) {
    __pending.set(id, { resolve: resolve, reject: reject });
    __emit({ kind: "request", id: id, type: "world-read", siteId: siteId, op: op, args: args });
  });
}

function __log(message) {
  __emit({ kind: "event", type: "log", message: String(message) });
}

function __enterPhase(name) {
  // Stage tag: no site, no fall journal, let the engine make an incident
  // — so with log the incident corridor.
  __emit({ kind: "event", type: "phase-entered", name: String(name) });
}

function __publishArtifact(siteId, op, args) {
  // The content of the product is the effect: script await It, to be able to catch He refused, and with ask / world-read Going together
  // request/response. args is lowering Location of the package ([id, path|content, opts]), As it was transmitted.
  var id = "r" + (++__nextReq);
  return new Promise(function (resolve, reject) {
    __pending.set(id, { resolve: resolve, reject: reject });
    __emit({ kind: "request", id: id, type: "publish-artifact", siteId: siteId, artifactOp: op, args: args });
  });
}

function __declareArtifact(siteId, op, args) {
  // Preinstalled product is a statement: Sync returns void, There is nothing to expect, so go the event channel report Sharing the same
  // FIFO — one of them marked report it must be later than its declaration
  // to reach the father’s process, and the order is guaranteed by this.
  __emit({ kind: "event", type: "declare-artifact", siteId: siteId, op: op, args: args });
}

function __report(siteId, item, artifactId) {
  // Remember, the script is never await It, so go event The corridor not request/response. The Father’s Process siteId ×
  // ordinal falling one line journal, This article reports**Arriving in order**It is a weight ( stdio FIFO guaranteed it).
  // item if there is a ring here JSON.stringify will be wrong — just in
  // report() on the call point, the script catch
  // or to give run The two were more than silent than a short item Well; the father’s process has the same custody.
  // artifactId when the absence JSON.stringify You have lost this key, and on the line, that’s why"No labels".
  __emit({ kind: "event", type: "report", siteId: siteId, item: item, artifactId: artifactId });
}

// — operation of the (boundary A of args) —
// The same as the budget context **within**using JSON.parse The script is created, so the script is context-native The object,
// The external realm of intrinsics Not a bit to get in (the top of this document) realm and the limitation).
// ⚠ Object.freeze is**by low**Cold: the embedded object is not frozen, the script can still be changed args.foo.bar. v1 Accept this
// The boundary — it is blocked "the hand is revalued args", it is not a
// security limit (the real reference was given by the calling party).
var __args = Object.freeze(JSON.parse(__argsJson));

globalThis.__host = {
  args: __args,
  createActor: __createActor,
  ask: __ask,
  worldRead: __worldRead,
  publishArtifact: __publishArtifact,
  declareArtifact: __declareArtifact,
  report: __report,
  log: __log,
  enterPhase: __enterPhase,
};

// — entering the station response consumption (from the external level)
// realm called by a string) —
globalThis.__deliver = function (line) {
  var msg = JSON.parse(line);
  if (msg.kind !== "response") return;
  var waiter = __pending.get(msg.id);
  if (!waiter) return;
  __pending.delete(msg.id);
  if (msg.ok) {
    waiter.resolve(msg.value);
    return;
  }
  // Refusing to context-native Error Crossing the border, bring it code/violations/finalText for the script try/catch Structured processing.
  var e = msg.error || {};
  var err = new Error(e.message || "workflow host error");
  if (e.name) err.name = e.name;
  if (e.code !== undefined) err.code = e.code;
  if (e.violations !== undefined) err.violations = e.violations;
  if (e.finalText !== undefined) err.finalText = e.finalText;
  waiter.reject(err);
};

function __complete(ok, payload) {
  if (ok) {
    __emit({ kind: "complete", ok: true, value: payload });
    return;
  }
  var wire;
  if (payload instanceof Error) {
    wire = {
      name: payload.name,
      message: payload.message,
      stack: payload.stack,
      code: payload.code,
      violations: payload.violations,
      finalText: payload.finalText,
    };
  } else {
    wire = { name: "Error", message: String(payload) };
  }
  __emit({ kind: "complete", ok: false, error: wire });
}

// The external realm Call it run script; always resolve (The mistake is converted complete It is easy to finish the outer level stdin).
globalThis.__execute = async function (runFn) {
  try {
    var value = await runFn(globalThis.__host);
    __complete(true, value);
  } catch (e) {
    __complete(false, e);
  }
};

// — prohibition of operation (belt; compilation of the diagnosis is
// suspenders): Date.now / argless new Date() / Math.random —
var __NativeDate = Date;
class __WorkflowDate extends __NativeDate {
  constructor() {
    if (arguments.length === 0) throw new Error("argless new Date() is disabled in workflows");
    super(...arguments);
  }
  static now() {
    throw new Error("Date.now() is disabled in workflows");
  }
  static parse(value) {
    return __NativeDate.parse(value);
  }
  static UTC() {
    return __NativeDate.UTC.apply(__NativeDate, arguments);
  }
}
globalThis.Date = __WorkflowDate;
Math.random = function () {
  throw new Error("Math.random() is disabled in workflows");
};
`;

  // ⚠ Of the two containment limitations (see the note above the function), the "no import" one is easier to trip over: **all internal functions must be anonymous**.
  // Rationale (this was true before the test was written): the desktop-agent CLI build uses `minify + keepNames`,
  // Under that combination esbuild marks **name-preserving** inner functions (variable declarations) `const send = …`, function declarations,
  // object literal properties) are rewritten to `__name(fn, "send")`, while `__name` is injected into the module scope by the action helper.
  // Once `toString()` appears in the text, the subprocess will throw a
  // ReferenceError — **it is only minified
  // and slipped through**, the source-level test is green. Anonymous functions assigned to members (`sandbox.__send = …`) are not rewritten at the real reference site,
  // So all below is using these two forms. verification requires running real packaging, compressed after product.

  const payload = deps.payload;

  // Independence realm: Naked context only ES intrinsics, Injection __send Transmitted + The real JSON.
  // The absence of the internal run, old journal and coded "{}": `args` The permanent definition is the unchanged side of the script,
  // This side of the sandbox is where it is established.
  const sandbox = {
    __argsJson: JSON.stringify(payload.args ?? {}),
  } as {
    __send: (line: string) => void;
    __argsJson: string;
    __deliver: (line: string) => void;
    __execute: (runFn: unknown) => Promise<void>;
  };
  sandbox.__send = (line) => {
    deps.stdout.write(`${line}\n`);
  };
  deps.vm.createContext(sandbox, { name: "workflow-sandbox" });
  deps.vm.runInContext(BOOTSTRAP, sandbox, { filename: "workflow-bootstrap.js" });

  // Compilation lowered The function ( context-native async fn; The await produced context Promise, import() No feedback will be mistaken).
  let runFn: unknown;
  try {
    runFn = deps.vm.runInContext(`(async (__host) => {\n${payload.lowered}\n})`, sandbox, {
      filename: "workflow-script.js",
    });
  } catch (error) {
    // lowered composite failure: to error-complete it ends with intention
    // **no** to be process.exit — writing on the pipe
    // stdout It is anxious, immediately exit Cut the newly issued complete (The father’s process is just seen"Untold and not finished",
    // Losted SyntaxError At this time there is no incident reader, The child’s process is naturally removed.
    const err = error as { name?: string; message?: string; stack?: string } | undefined;
    deps.stdout.write(
      `${JSON.stringify({
        kind: "complete",
        ok: false,
        error: {
          name: err?.name ?? "SyntaxError",
          message: err?.message ?? String(error),
          stack: err?.stack,
        },
      })}\n`,
    );
    return Promise.resolve();
  }

  // stdin Keeping the event cycle survive; each line is fed context of __deliver.
  const reader = deps.createInterface({ input: deps.stdin });
  reader.on("line", (line: string) => {
    if (!line.trim()) return;
    sandbox.__deliver(line);
  });

  // Run Screenplay; Closed at the end stdin, The process with the free event cycle naturally leaves (the father process will also be received complete after kill).
  return sandbox.__execute(runFn).then(
    () => reader.close(),
    () => reader.close(),
  );
}

/** In the entrance document runId Along with the safety set of characters `_`(The document name and the head note share the same cleansing). */
function safeRunId(runId: string): string {
  return runId.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Rendering sandbox input file: one part of its included ESM, harness Write it on the disk `node <entry>` to start.
 *
 * The content: payload as JSON Number of words (`JSON.stringify` The output is legal JS Expression) and by `toString()`
 * and embedded {@link childMain}, Exported `start(deps)`, Two top logic points:
 *   - The upper limit best-effort: Lack of road by true flag `--max-old-space-size` to enter into force; SEA from re-exec not to communicate
 *     The flag,`execArgv` Only when it is not `v8.setFlagsFromString`(Effect is not guaranteed, the same amount as the atomic command side);
 *   - The judgment is:`realpath(argv[1])` In the same way with this document (`node <entry>`)using process of
 *     vm/readline/stdio Self-developed and being SEA The child command `import()` The judgment is false, by the child’s order `start`.
 *     compared realpath Not the naked path: macOS of tmpdir by `/var → /private/var` the symbol link,
 *     `import.meta.url` It is the real path after the analysis, the naked comparison will make the subprocess silently not start.
 *
 * The only value is childMain the source text and payload JSON. childMain
 * not a problem with your own template — the value is
 * **The operating period of the string**, The embedded text will not be analyzed again; the real risk is childMain It contains restrictions
 * That side (see its note). generated top-layer code intentionally does not use the template letter size, not to be with the external layer `${}` The fight.
 */
export function renderChildEntry(payload: ChildPayload, meta: { runId: string }): string {
  const runId = safeRunId(meta.runId);
  return `// orvlet dynamic workflow run ${runId}
// Generated by @orvlet/dynamic-workflow-runtime before every launch; safe to delete once the run has settled.
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import vm from "node:vm";

export const payload = ${JSON.stringify(payload)};

const main = ${childMain.toString()};

export const start = (deps) => main({ ...deps, payload });

if (
  typeof payload.maxOldSpaceSizeMb === "number" &&
  Number.isFinite(payload.maxOldSpaceSizeMb) &&
  payload.maxOldSpaceSizeMb > 0 &&
  !process.execArgv.some((arg) => arg.startsWith("--max-old-space-size"))
) {
  try {
    setFlagsFromString("--max-old-space-size=" + Math.trunc(payload.maxOldSpaceSizeMb));
  } catch {
    // best-effort: V8 The flags that have been consumed during the start period may not be considered, failure does not affect run.
  }
}

let isProcessEntry = false;
try {
  isProcessEntry =
    process.argv[1] !== undefined &&
    realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isProcessEntry = false;
}
if (isProcessEntry) {
  void start({ vm, createInterface, stdin: process.stdin, stdout: process.stdout });
}
`;
}
