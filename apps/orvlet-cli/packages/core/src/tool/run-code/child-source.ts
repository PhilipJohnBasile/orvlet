// Source of the RunCode program process (specs/programmatic-tool-calling.md, "Isolation").
//
// The process is started with `node --permission --disallow-code-generation-from-strings -e
// <PROGRAM_PROCESS_SOURCE>`. Its outer realm only moves lines between stdio and a fresh V8 context
// created with `vm.constants.DONT_CONTEXTIFY`; the program runs in that context. Nothing of the
// outer realm is placed in the context: the outer realm reads and writes it through strings only
// (`__rc_*` functions defined from inside), so the program cannot reach `process`, `require` or
// any other Node API.
//
// Kept as plain strings (no template substitutions) so that bundling and minification cannot
// rewrite them.

import { MODELS_BOOTSTRAP } from "./child-models-source.js";

/** Runs inside the program context before the program. Plain ES2022, no Node APIs. */
const CONTEXT_BOOTSTRAP_HEAD = String.raw`
"use strict";
(function () {
  var MAX_OUTPUT_BYTES = 1048576;
  var outbox = [];
  var outputBytes = 0;
  var droppedBytes = 0;
  var sequence = 0;
  var pending = new Map();
  var done = false;
  var names = JSON.parse(globalThis.__rc_names);
  var declarations = JSON.parse(globalThis.__rc_declarations);
  delete globalThis.__rc_names;
  delete globalThis.__rc_declarations;
  var cellFailed = false;

  function send(message) {
    outbox.push(JSON.stringify(message));
  }

  function show(value) {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack ? String(value.stack) : value.name + ": " + value.message;
    if (value === undefined) return "undefined";
    if (typeof value === "function") return "[function]";
    if (typeof value === "bigint") return value.toString() + "n";
    if (typeof value === "symbol") return value.toString();
    try {
      var text = JSON.stringify(value, null, 2);
      return text === undefined ? String(value) : text;
    } catch (error) {
      return String(value);
    }
  }

  function log() {
    var parts = [];
    for (var index = 0; index < arguments.length; index += 1) parts.push(show(arguments[index]));
    var text = parts.join(" ");
    if (outputBytes + text.length + 1 > MAX_OUTPUT_BYTES) {
      droppedBytes += text.length + 1;
      return;
    }
    outputBytes += text.length + 1;
    send({ kind: "log", text: text });
  }

  function makeCall(name) {
    return function (input) {
      if (done) return Promise.reject(new Error("The program has already finished."));
      var payload;
      try {
        payload = JSON.stringify(input === undefined ? {} : input);
      } catch (error) {
        return Promise.reject(new TypeError("The input of tools." + name + " must be JSON: " + error.message));
      }
      if (payload === undefined) {
        return Promise.reject(new TypeError("The input of tools." + name + " must be a JSON object."));
      }
      sequence += 1;
      var id = "c" + sequence;
      return new Promise(function (resolve, reject) {
        pending.set(id, { resolve: resolve, reject: reject });
        outbox.push('{"kind":"call","id":' + JSON.stringify(id) + ',"tool":' + JSON.stringify(name) + ',"input":' + payload + "}");
      });
    };
  }

  var passThrough = { then: true, toJSON: true, toString: true, valueOf: true, constructor: true, inspect: true };
  function buildTools(toolNames, toolDeclarations) {
    var target = Object.create(null);
    for (var index = 0; index < toolNames.length; index += 1) {
      Object.defineProperty(target, toolNames[index], { value: makeCall(toolNames[index]), enumerable: true });
    }
    Object.defineProperty(target, "$names", { value: Object.freeze(toolNames.slice()) });
    Object.defineProperty(target, "$describe", {
      value: function (name) {
        if (name === undefined) return toolDeclarations["*"];
        if (Object.prototype.hasOwnProperty.call(toolDeclarations, name) && name !== "*") return toolDeclarations[name];
        throw new Error("Tool " + String(name) + " is not available to this program.");
      },
    });
    Object.freeze(target);
    var callable = toolNames.length > 0 ? toolNames.join(", ") : "none";
    return new Proxy(target, {
      get: function (object, key) {
        if (typeof key !== "string" || key in object) return object[key];
        if (Object.prototype.hasOwnProperty.call(passThrough, key)) return undefined;
        throw new Error("Tool " + key + " is not available to this program. Callable tools: " + callable + ".");
      },
      set: function () {
        return false;
      },
    });
  }
  var tools = buildTools(names, declarations);

  // Remote code mode (specs/remote-code-mode.md): read-only access to the runner folder, answered
  // by the outer realm on the runner. Absent in a local program.
  var hostEnabled = globalThis.__rc_host === "1";
  delete globalThis.__rc_host;
  if (hostEnabled) {
    var hostCall = function (op, path) {
      if (done) return Promise.reject(new Error("The program has already finished."));
      if (path !== undefined && typeof path !== "string") return Promise.reject(new TypeError("host." + op + " needs a path string."));
      sequence += 1;
      var id = "h" + sequence;
      return new Promise(function (resolve, reject) {
        pending.set(id, { resolve: resolve, reject: reject });
        send({ kind: "host", id: id, op: op, path: path === undefined ? "." : path });
      });
    };
    var hostObject = Object.freeze({
      readFile: function (path) { return hostCall("readFile", path); },
      listFiles: function (path) { return hostCall("listFiles", path === undefined ? "." : path).then(function (text) { return JSON.parse(text); }); },
      info: function () { return hostCall("info").then(function (text) { return JSON.parse(text); }); },
    });
    Object.defineProperty(globalThis, "host", { value: hostObject, writable: false, configurable: false, enumerable: false });
  }

`;
const CONTEXT_BOOTSTRAP_TAIL = String.raw`
  var consoleObject = Object.freeze({ log: log, info: log, warn: log, error: log, debug: log });

  function define(name, value) {
    Object.defineProperty(globalThis, name, { value: value, writable: false, configurable: false, enumerable: false });
  }

  // A kernel replaces "tools" for every cell with the tools offered to that step.
  Object.defineProperty(globalThis, "tools", { value: tools, writable: false, configurable: true, enumerable: false });
  define("__rc_newCell", function (namesJson, declarationsJson) {
    Object.defineProperty(globalThis, "tools", {
      value: buildTools(JSON.parse(namesJson), JSON.parse(declarationsJson)),
      writable: false,
      configurable: true,
      enumerable: false,
    });
    pending.clear();
    outbox = [];
    outputBytes = 0;
    droppedBytes = 0;
    cellFailed = false;
    done = false;
  });
  define("print", log);
  define("console", consoleObject);
  define("__rc_deliver", function (line) {
    var message = JSON.parse(line);
    if (!message || message.kind !== "result") return;
    var waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.ok === true) {
      waiter.resolve(String(message.text));
      return;
    }
    var error = new Error(String(message.text));
    error.name = "ToolError";
    error.tool = String(message.tool);
    waiter.reject(error);
  });
  define("__rc_drain", function () {
    if (outbox.length === 0) return "";
    var text = outbox.join("\n");
    outbox = [];
    return text;
  });
  define("__rc_isDone", function () {
    return done;
  });
  define("__rc_start", function (program) {
    var result;
    try {
      result = program();
    } catch (error) {
      result = Promise.reject(error);
    }
    Promise.resolve(result).then(
      function (value) {
        done = true;
        send({ kind: "complete", ok: true, value: value === undefined ? null : show(value), droppedBytes: droppedBytes });
      },
      function (error) {
        done = true;
        var isObject = error !== null && typeof error === "object";
        send({
          kind: "complete",
          ok: false,
          error: {
            name: isObject && typeof error.name === "string" ? error.name : "Error",
            message: isObject && error.message !== undefined ? String(error.message) : show(error),
            stack: isObject && typeof error.stack === "string" ? error.stack : null,
          },
          droppedBytes: droppedBytes,
        });
      },
    );
  });
})();
`;

const CONTEXT_BOOTSTRAP = CONTEXT_BOOTSTRAP_HEAD + MODELS_BOOTSTRAP + CONTEXT_BOOTSTRAP_TAIL;

/** The outer realm of the program process. CommonJS, evaluated with `node -e`. */
export const PROGRAM_PROCESS_SOURCE = String.raw`
"use strict";
const vm = require("node:vm");
for (const name of ["fetch", "WebSocket", "EventSource", "Request", "Response", "Headers", "FormData", "XMLHttpRequest", "WebAssembly"]) {
  try { delete globalThis[name]; } catch (error) {}
}
const CONTEXT_BOOTSTRAP = ` + JSON.stringify(CONTEXT_BOOTSTRAP) + String.raw`;
let context;
let started = false;
let finished = false;
let buffered = "";
let poller;
// A kernel (specs/programmatic-tool-calling.md, "Persistent kernels") keeps the context between
// cells; only a "run" message starts the next cell.
let persistent = false;
let cellRunning = false;
// Remote code mode: started on a runner with this flag, the outer realm answers host.* reads
// inside the folder it was started in (Node's permission model allows reading only there).
const HOST_MODE = process.argv.includes("--orvlet-code-host");
const HOST_MAX_READ_BYTES = 1048576;
const HOST_MAX_LIST = 1000;

function hostAnswer(id, ok, text, op) {
  try {
    context.__rc_deliver(JSON.stringify({ kind: "result", id: id, ok: ok, text: text, tool: "host." + op }));
  } catch (error) {}
}

function handleHost(message) {
  const fs = require("node:fs");
  const path = require("node:path");
  const id = typeof message.id === "string" ? message.id : "";
  const op = message.op;
  if (op === "info") {
    hostAnswer(id, true, JSON.stringify({ hostname: require("node:os").hostname(), folder: process.cwd(), platform: process.platform, home: process.env.HOME || null, pid: process.pid }), op);
    return;
  }
  let real;
  try {
    const root = fs.realpathSync(process.cwd());
    const requested = typeof message.path === "string" ? message.path : ".";
    real = fs.realpathSync(path.resolve(root, requested));
    const rel = path.relative(root, real);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("Only files inside the runner folder can be read.");
  } catch (error) {
    hostAnswer(id, false, error && error.message ? String(error.message) : String(error), op);
    return;
  }
  try {
    if (op === "readFile") {
      const stat = fs.statSync(real);
      if (!stat.isFile()) throw new Error("Not a file.");
      if (stat.size > HOST_MAX_READ_BYTES) throw new Error("The file is larger than 1 MiB.");
      hostAnswer(id, true, fs.readFileSync(real, "utf8"), op);
    } else if (op === "listFiles") {
      const entries = fs.readdirSync(real, { withFileTypes: true }).slice(0, HOST_MAX_LIST).map((entry) => entry.name + (entry.isDirectory() ? "/" : ""));
      hostAnswer(id, true, JSON.stringify(entries.sort()), op);
    } else {
      hostAnswer(id, false, "Unknown host operation.", String(op));
    }
  } catch (error) {
    hostAnswer(id, false, error && error.message ? String(error.message) : String(error), op);
  }
}

function write(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function finish() {
  if (finished) return;
  finished = true;
  if (poller) clearInterval(poller);
  process.stdout.write("", () => process.exit(0));
}

function fail(name, message) {
  // "fatal": the process ends after this message, so a kernel's state is gone.
  write({ kind: "complete", ok: false, fatal: true, error: { name: name, message: message, stack: null }, droppedBytes: 0 });
  finish();
}

function flush() {
  if (!context || finished) return;
  let text;
  let done;
  try {
    text = vm.runInContext("__rc_drain()", context, { timeout: 2000 });
    done = vm.runInContext("__rc_isDone()", context, { timeout: 2000 });
  } catch (error) {
    fail("Error", "The program's output could not be read: " + (error && error.message ? error.message : String(error)));
    return;
  }
  if (typeof text === "string" && text.length > 0) {
    let forward = text;
    if (HOST_MODE) {
      const kept = [];
      for (const line of text.split("\n")) {
        if (line.startsWith('{"kind":"host"')) {
          try { handleHost(JSON.parse(line)); } catch (error) { fail("Error", "Invalid host message."); return; }
        } else kept.push(line);
      }
      forward = kept.join("\n");
    }
    if (forward.length > 0) process.stdout.write(forward + "\n");
  }
  if (done === true) {
    if (!persistent) {
      finish();
      return;
    }
    cellRunning = false;
    if (poller) clearInterval(poller);
    poller = undefined;
  }
}

function startCell(code, syncTimeoutMs) {
  let program;
  try {
    program = vm.runInContext("(" + code + ")", context, { filename: "program.js", lineOffset: -1, timeout: 2000 });
  } catch (error) {
    fail(error && error.name ? String(error.name) : "SyntaxError", error && error.message ? String(error.message) : String(error));
    return;
  }
  context.__rc_program = program;
  cellRunning = true;
  poller = setInterval(flush, 5);
  try {
    vm.runInContext("(function (program) { delete globalThis.__rc_program; __rc_start(program); })(globalThis.__rc_program);", context, {
      filename: "program.js",
      timeout: syncTimeoutMs,
    });
  } catch (error) {
    fail(error && error.name ? String(error.name) : "Error", error && error.message ? String(error.message) : String(error));
  }
}

function begin(start) {
  persistent = start.persistent === true;
  context = vm.createContext(vm.constants.DONT_CONTEXTIFY, {
    name: "RunCode program",
    codeGeneration: { strings: false, wasm: false },
  });
  context.__rc_host = HOST_MODE && start.host === true ? "1" : "";
  context.__rc_names = JSON.stringify(start.names);
  context.__rc_declarations = JSON.stringify(start.declarations);
  vm.runInContext(CONTEXT_BOOTSTRAP, context, { filename: "run-code-sdk.js", timeout: 2000 });
  startCell(start.code, start.syncTimeoutMs);
}

function nextCell(run) {
  try {
    context.__rc_newCell(JSON.stringify(run.names), JSON.stringify(run.declarations));
  } catch (error) {
    fail("Error", "The kernel could not start the next cell.");
    return;
  }
  startCell(run.code, run.syncTimeoutMs);
}

function onLine(line) {
  if (!started) {
    started = true;
    let start;
    try {
      start = JSON.parse(line);
    } catch (error) {
      fail("Error", "Invalid start message.");
      return;
    }
    begin(start);
    return;
  }
  if (!context || finished) return;
  if (persistent && !cellRunning) {
    let run;
    try {
      run = JSON.parse(line);
    } catch (error) {
      fail("Error", "Invalid kernel message.");
      return;
    }
    if (run && run.kind === "run" && typeof run.code === "string") nextCell(run);
    // A late tool result for a finished cell is ignored.
    return;
  }
  try {
    context.__rc_deliver(line);
  } catch (error) {
    fail("Error", "Invalid tool result message.");
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  let index;
  while ((index = buffered.indexOf("\n")) >= 0) {
    const line = buffered.slice(0, index);
    buffered = buffered.slice(index + 1);
    if (line.length > 0) onLine(line);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

/**
 * macOS Seatbelt profile for the program process: no network, no file writes (besides
 * /dev/null). Reads stay allowed because the Node runtime itself must load; Node's permission
 * model already refuses file system access from JavaScript.
 */
export const PROGRAM_SEATBELT_PROFILE =
  '(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write-data (literal "/dev/null"))';
