// A small Debug Adapter Protocol server for tests (specs/debugging.md "Verification").
//
// The "program" is a text file; each line is one statement:
//   x = 3            assigns a number variable
//   print hello      writes "hello\n" as program output
//   loop             never finishes (continue keeps running; pause stops here)
//   crash            the adapter exits with code 3 and writes to stderr
//   child other.txt  asks the client to start a child session (startDebugging, TCP mode only)
// Anything else is a no-op. Execution ends after the last line.
//
// stdio mode by default; `--port N` listens on 127.0.0.1:N and serves each connection as a
// session. FAKE_DAP_LOG (a file path) receives one line per request and a `debuggee <pid>` line.

import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:net";

const LOG = process.env.FAKE_DAP_LOG;
const portIndex = process.argv.indexOf("--port");
const debuggees = new Set();

function log(line) {
  if (LOG) appendFileSync(LOG, `${line}\n`);
}

function killDebuggees() {
  for (const child of debuggees) child.kill("SIGKILL");
  debuggees.clear();
}

function serve(input, output, onEnd) {
  let buffer = Buffer.alloc(0);
  let seq = 1;
  const state = { program: [], path: "", line: 0, vars: {}, breakpoints: new Map(), fnBreakpoints: [], hits: new Map(), configured: false, pendingLaunch: null, stopOnEntry: false, running: false, ended: false };
  const pendingReverse = new Map();

  const send = (message) => {
    const body = Buffer.from(JSON.stringify({ seq: seq++, ...message }), "utf8");
    output.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
  };
  const respond = (request, body = {}, success = true, message) =>
    send({ type: "response", request_seq: request.seq, command: request.command, success, body, ...(message ? { message } : {}) });
  const event = (name, body = {}) => send({ type: "event", event: name, body });
  const stopped = (reason) => {
    state.running = false;
    event("stopped", { reason, threadId: 1, allThreadsStopped: true });
  };
  const end = () => {
    if (state.ended) return;
    state.ended = true;
    state.running = false;
    event("exited", { exitCode: 0 });
    event("terminated", {});
  };
  const evaluate = (expression) => {
    const names = Object.keys(state.vars);
    return new Function(...names, `return (${expression});`)(...names.map((name) => state.vars[name]));
  };
  const shouldBreak = () => {
    const bp = state.breakpoints.get(state.line + 1);
    if (!bp) return false;
    const hits = (state.hits.get(state.line + 1) ?? 0) + 1;
    state.hits.set(state.line + 1, hits);
    if (bp.hitCondition && hits < Number(bp.hitCondition)) return false;
    if (bp.condition && !evaluate(bp.condition)) return false;
    return true;
  };
  const exec = async () => {
    const text = state.program[state.line] ?? "";
    const assign = /^(\w+)\s*=\s*(-?\d+)$/.exec(text.trim());
    if (assign) state.vars[assign[1]] = Number(assign[2]);
    if (text.startsWith("print ")) event("output", { category: "stdout", output: `${text.slice(6)}\n` });
    if (text.trim() === "crash") {
      process.stderr.write("fake adapter crashed on purpose\n");
      process.exit(3);
    }
    if (text.startsWith("child ")) {
      const reverseSeq = seq;
      send({ type: "request", command: "startDebugging", arguments: { request: "launch", configuration: { program: text.slice(6).trim(), stopOnEntry: true } } });
      await new Promise((resolve) => pendingReverse.set(reverseSeq, resolve));
    }
    state.line += 1;
  };
  const run = async (mode) => {
    state.running = true;
    if (mode === "step") {
      await exec();
      if (state.line >= state.program.length) return end();
      return stopped("step");
    }
    for (;;) {
      if (!state.running) return;
      if (state.line >= state.program.length) return end();
      if ((state.program[state.line] ?? "").trim() === "loop") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        continue;
      }
      await exec();
      if (state.line >= state.program.length) return end();
      if (shouldBreak()) return stopped("breakpoint");
    }
  };
  const startDebuggee = () => {
    // FAKE_DAP_DEBUGGEE_STDOUT_KIB: the debuggee writes that much to the adapter's own stdout (like
    // dlv's default output mode) and logs `debuggee-done` when every write has gone through.
    const kib = Number(process.env.FAKE_DAP_DEBUGGEE_STDOUT_KIB ?? 0);
    const script = kib > 0
      ? `const fs = require("fs"); const chunk = "x".repeat(1023) + "\\n"; for (let i = 0; i < ${kib}; i += 1) fs.writeSync(1, chunk); if (process.env.FAKE_DAP_LOG) fs.appendFileSync(process.env.FAKE_DAP_LOG, "debuggee-done\\n"); setInterval(() => {}, 1000);`
      : "setInterval(() => {}, 1000)";
    const child = spawn(process.execPath, ["-e", script], { stdio: kib > 0 ? ["ignore", "inherit", "ignore"] : "ignore" });
    debuggees.add(child);
    log(`debuggee ${child.pid}`);
  };

  const handle = async (request) => {
    log(request.command);
    const args = request.arguments ?? {};
    switch (request.command) {
      case "initialize":
        respond(request, {
          supportsConfigurationDoneRequest: true,
          supportsConditionalBreakpoints: true,
          supportsHitConditionalBreakpoints: true,
          supportsFunctionBreakpoints: true,
          supportsTerminateRequest: true,
        });
        return;
      case "launch":
        state.path = args.program;
        state.program = readFileSync(args.program, "utf8").split("\n").filter((line) => line.length > 0);
        state.stopOnEntry = args.stopOnEntry === true;
        state.pendingLaunch = request;
        startDebuggee();
        event("initialized");
        return;
      case "attach":
        state.program = ["loop"];
        state.path = "attached";
        respond(request);
        event("initialized");
        return;
      case "setBreakpoints": {
        const lines = (args.breakpoints ?? []).map((bp) => bp.line);
        for (const [line] of state.breakpoints) if (!lines.includes(line)) state.breakpoints.delete(line);
        for (const bp of args.breakpoints ?? []) state.breakpoints.set(bp.line, bp);
        respond(request, { breakpoints: (args.breakpoints ?? []).map((bp) => ({ verified: bp.line !== 999, line: bp.line, ...(bp.line === 999 ? { message: "no code at line 999" } : {}) })) });
        return;
      }
      case "setFunctionBreakpoints":
        state.fnBreakpoints = args.breakpoints ?? [];
        respond(request, { breakpoints: state.fnBreakpoints.map(() => ({ verified: true })) });
        return;
      case "configurationDone":
        state.configured = true;
        respond(request);
        if (state.pendingLaunch) {
          respond(state.pendingLaunch);
          state.pendingLaunch = null;
          if (state.stopOnEntry) stopped("entry");
          else void run("continue");
        }
        return;
      case "threads":
        respond(request, { threads: [{ id: 1, name: "MainThread" }] });
        return;
      case "stackTrace":
        respond(request, {
          stackFrames: [
            { id: 100 + state.line, name: "main", source: { path: state.path }, line: state.line + 1, column: 1 },
            { id: 1, name: "<module>", source: { path: state.path }, line: 1, column: 1 },
          ].slice(0, args.levels ?? 20),
          totalFrames: 2,
        });
        return;
      case "scopes":
        respond(request, { scopes: [{ name: "Locals", variablesReference: 10, expensive: false }, { name: "Globals", variablesReference: 11, expensive: true }] });
        return;
      case "variables":
        if (args.variablesReference === 10) {
          respond(request, { variables: [...Object.entries(state.vars).map(([name, value]) => ({ name, value: String(value), type: "int", variablesReference: 0 })), { name: "obj", value: "{...}", type: "dict", variablesReference: 12 }] });
        } else if (args.variablesReference === 12) {
          respond(request, { variables: [{ name: "inner", value: "'deep'", type: "str", variablesReference: 0 }] });
        } else respond(request, { variables: [] });
        return;
      case "evaluate":
        try {
          respond(request, { result: String(evaluate(args.expression)), type: "int", variablesReference: 0 });
        } catch (error) {
          respond(request, {}, false, `NameError: ${error.message}`);
        }
        return;
      case "continue":
        respond(request, { allThreadsContinued: true });
        void run("continue");
        return;
      case "next":
      case "stepIn":
      case "stepOut":
        if (args.threadId !== 1) {
          respond(request, {}, false, `Unknown thread ${args.threadId}`);
          return;
        }
        respond(request);
        void run("step");
        return;
      case "pause":
        respond(request);
        state.running = false;
        stopped("pause");
        return;
      case "terminate":
        respond(request);
        killDebuggees();
        end();
        return;
      case "disconnect":
        respond(request);
        if (args.terminateDebuggee !== false) killDebuggees();
        onEnd();
        return;
      default:
        respond(request, {}, false, `unknown command ${request.command}`);
    }
  };

  input.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, headerEnd).toString("ascii"))[1]);
      if (buffer.length < headerEnd + 4 + length) return;
      const message = JSON.parse(buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8"));
      buffer = buffer.subarray(headerEnd + 4 + length);
      if (message.type === "response") {
        pendingReverse.get(message.request_seq)?.(message);
        continue;
      }
      void handle(message);
    }
  });
  input.on("end", onEnd);
}

if (portIndex >= 0) {
  const port = Number(process.argv[portIndex + 1]);
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    const first = connections === 1;
    serve(socket, socket, () => {
      socket.end();
      if (first) {
        killDebuggees();
        server.close();
        process.exit(0);
      }
    });
  });
  // Starting to listen late exercises the client's connect retry.
  setTimeout(() => server.listen(port, "127.0.0.1"), 150);
} else {
  serve(process.stdin, process.stdout, () => {
    killDebuggees();
    process.exit(0);
  });
}
