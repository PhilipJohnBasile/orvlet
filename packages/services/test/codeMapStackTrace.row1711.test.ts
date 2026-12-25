// Row 1711 (specs/code-map.md, "Stack traces"): a pasted Python, Node, Rust or Java stack trace
// becomes a task context packet whose first anchors are the indexed workspace files and lines the
// trace names, in stack order; frames outside the workspace are ignored and frames that match no
// indexed file are reported. The Python, Node and Rust traces are produced by really running the
// fixture with the interpreters/compiler on this machine; the Java trace is the JVM's standard format
// (no Java runtime is installed here, so it cannot be produced live).
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/services/test/codeMapStackTrace.row1711.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { CodeMapQueryResult } from "@orvlet/shared";
import type { Envelope } from "../src/code-map/codeMapPacket.js";
import { createCodeMapParser } from "../src/code-map/codeMapParser.js";
import { createCodeMapService } from "../src/code-map/codeMapService.js";
import { createCodeMapStore } from "../src/code-map/codeMapStore.js";
import { matchStackFrames, parseStackTrace } from "../src/code-map/codeMapStackTrace.js";

const exec = promisify(execFile);

const FIXTURE: Record<string, string> = {
  // Python: main → handlers.resolve → json (standard library, outside the workspace).
  "py/app/__init__.py": "",
  "py/app/handlers.py": ["import json", "", "", "def resolve(payload):", "    return json.loads(payload)", ""].join("\n"),
  "py/app/main.py": [
    "import sys",
    "sys.path.insert(0, __file__.rsplit('/', 2)[0])",
    "from app.handlers import resolve",
    "",
    "",
    "def run():",
    "    return resolve('{broken')",
    "",
    "",
    "run()",
    "",
  ].join("\n"),
  // Node: server → routes.handle → a package under node_modules (never indexed).
  "web/server.js": ['const { handle } = require("./routes.js");', "", "function start() {", "  handle({});", "}", "", "start();", ""].join("\n"),
  "web/routes.js": [
    'const lib = require("fake-lib");',
    "",
    "function handle(request) {",
    "  return lib.call(() => request.user.name);",
    "}",
    "",
    "module.exports = { handle };",
    "",
  ].join("\n"),
  "web/node_modules/fake-lib/index.js": "module.exports = { call(callback) { return callback(); } };\n",
  // Rust: main → store::lookup → unwrap on None.
  "rs/src/main.rs": ["mod store;", "", "fn main() {", "    let value = store::lookup(\"missing\");", "    println!(\"{value}\");", "}", ""].join("\n"),
  "rs/src/store.rs": [
    "pub fn lookup(key: &str) -> u32 {",
    "    let found: Option<u32> = if key == \"present\" { Some(1) } else { None };",
    "    found.unwrap()",
    "}",
    "",
  ].join("\n"),
  // Java: Main.main → Bar.run → Objects.requireNonNull (JDK, outside the workspace).
  "java/src/main/java/com/example/Bar.java": [
    "package com.example;",
    "",
    "import java.util.Objects;",
    "",
    "public class Bar {",
    "  public int run(String value) {",
    "    return Objects.requireNonNull(value).length();",
    "  }",
    "}",
    "",
  ].join("\n"),
  "java/src/main/java/com/example/Main.java": [
    "package com.example;",
    "",
    "public class Main {",
    "  public static void main(String[] args) {",
    "    new Bar().run(null);",
    "  }",
    "}",
    "",
  ].join("\n"),
};

const JAVA_TRACE = [
  'Exception in thread "main" java.lang.NullPointerException',
  "\tat java.base/java.util.Objects.requireNonNull(Objects.java:233)",
  "\tat com.example.Bar.run(Bar.java:7)",
  "\tat com.example.Main.main(Main.java:5)",
  "\tat com.example.Missing.call(Missing.java:12)",
].join("\n");

interface Harness {
  root: string;
  base: string;
  packet(stackTrace: string): Promise<Envelope>;
  cleanup(): Promise<void>;
}

async function harness(): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-code-trace-"));
  const root = join(base, "project");
  for (const [path, content] of Object.entries(FIXTURE)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const service = createCodeMapService({ store: createCodeMapStore(join(base, "data")), createParser: createCodeMapParser });
  const workspace = { workspacePath: root };
  await service.build({ workspace });
  await service.whenIdle();
  return {
    root,
    base,
    async packet(stackTrace) {
      const result: CodeMapQueryResult = await service.queryForAgent({ workspace, query: { action: "packet", stackTrace, budgetTokens: 4_096 } });
      return JSON.parse(result.text) as Envelope;
    },
    async cleanup() {
      service.disposeAll();
      await rm(base, { recursive: true, force: true });
    },
  };
}

/** Runs a command that is expected to fail and returns its stderr (the trace). */
async function failingStderr(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  try {
    await exec(file, args, { cwd, env, timeout: 60_000 });
  } catch (error) {
    return String((error as { stderr?: string }).stderr ?? "");
  }
  throw new Error(`${file} did not fail`);
}

async function available(file: string, args: string[]): Promise<boolean> {
  return exec(file, args, { timeout: 20_000 }).then(
    () => true,
    () => false,
  );
}

function matchedOrder(envelope: Envelope): string[] {
  return (envelope.trace?.frames ?? []).filter((frame) => frame.match === "matched").map((frame) => `${frame.path}:${frame.line ?? ""}`);
}

function traceSymbols(envelope: Envelope): string[] {
  return envelope.symbols.filter((symbol) => symbol.role === "trace").map((symbol) => symbol.id);
}

test("the code map indexes Rust and Java files with definitions", async () => {
  const h = await harness();
  try {
    const envelope = await h.packet("thread 'main' panicked at rs/src/store.rs:3:11:\n\tat com.example.Bar.run(Bar.java:7)");
    assert.equal(envelope.index.files, 9, "py (3), web (2, node_modules is skipped), rs (2), java (2)");
    assert.deepEqual(traceSymbols(envelope), ["rs/src/store.rs:lookup", "java/src/main/java/com/example/Bar.java:Bar.run"]);
  } finally {
    await h.cleanup();
  }
});

test("a real Python traceback anchors its workspace frames in stack order and ignores the standard library", async (t) => {
  if (!(await available("python3", ["--version"]))) return t.skip("python3 is not installed");
  const h = await harness();
  try {
    const trace = await failingStderr("python3", ["py/app/main.py"], h.root);
    assert.match(trace, /Traceback \(most recent call last\)/u);
    assert.match(trace, /json[/\\]decoder\.py/u, "the trace really passes through the standard library");
    const envelope = await h.packet(trace);
    assert.deepEqual(matchedOrder(envelope), ["py/app/main.py:10", "py/app/main.py:7", "py/app/handlers.py:5"]);
    assert.deepEqual(traceSymbols(envelope), ["py/app/main.py:run", "py/app/handlers.py:resolve"]);
    // The first symbols of the packet are the trace's anchors.
    assert.deepEqual(envelope.symbols.slice(0, 2).map((symbol) => symbol.role), ["trace", "trace"]);
    assert.ok((envelope.trace?.outsideWorkspace ?? 0) >= 2, "json/__init__.py and json/decoder.py frames are outside the workspace");
    assert.equal(envelope.trace?.unmatched, 0);
    assert.ok(envelope.trace?.frames.every((frame) => frame.match !== "matched" || frame.state === "verified"));
    assert.ok(envelope.excerpts.some((excerpt) => excerpt.symbol === "py/app/handlers.py:resolve" && excerpt.text.includes("json.loads")));
  } finally {
    await h.cleanup();
  }
});

test("a real Node trace anchors workspace frames, ignores node_modules and node: internals", async () => {
  const h = await harness();
  try {
    const trace = await failingStderr(process.execPath, ["web/server.js"], h.root);
    assert.match(trace, /TypeError/u);
    assert.match(trace, /node_modules[/\\]fake-lib/u);
    assert.match(trace, /node:internal/u);
    const envelope = await h.packet(trace);
    assert.deepEqual(matchedOrder(envelope), ["web/routes.js:4", "web/routes.js:4", "web/server.js:4", "web/server.js:7"].filter((value, index, all) => all.indexOf(value) === index));
    assert.equal(traceSymbols(envelope)[0], "web/routes.js:handle");
    assert.ok(traceSymbols(envelope).includes("web/server.js:start"));
    assert.ok((envelope.trace?.outsideWorkspace ?? 0) >= 1, "the fake-lib frame is outside the workspace");
    assert.equal(envelope.trace?.unmatched, 0);
  } finally {
    await h.cleanup();
  }
});

test("a real Rust panic backtrace anchors workspace frames and ignores the toolchain's library", async (t) => {
  if (!(await available("rustc", ["--version"]))) return t.skip("rustc is not installed");
  const h = await harness();
  try {
    const binary = join(h.base, "trace-bin");
    await exec("rustc", ["-g", "-C", "panic=unwind", "rs/src/main.rs", "-o", binary], { cwd: h.root, timeout: 120_000 });
    const trace = await failingStderr(binary, [], h.root, { ...process.env, RUST_BACKTRACE: "1" });
    assert.match(trace, /panicked at rs\/src\/store\.rs:3:11/u);
    assert.match(trace, /library[/\\](?:core|std)[/\\]src/u, "the backtrace passes through the standard library");
    const envelope = await h.packet(trace);
    const order = matchedOrder(envelope);
    assert.equal(order[0], "rs/src/store.rs:3");
    assert.equal(new Set(order).size, order.length, "the panic line and its backtrace frame are one frame");
    assert.ok(order.includes("rs/src/main.rs:4"));
    assert.ok(order.indexOf("rs/src/store.rs:3") < order.indexOf("rs/src/main.rs:4"));
    assert.deepEqual(traceSymbols(envelope).slice(0, 2), ["rs/src/store.rs:lookup", "rs/src/main.rs:main"]);
    assert.ok((envelope.trace?.outsideWorkspace ?? 0) >= 1);
    assert.equal(envelope.trace?.unmatched, 0);
  } finally {
    await h.cleanup();
  }
});

test("a Java trace anchors by package path, ignores JDK frames and reports frames it could not match", async () => {
  const h = await harness();
  try {
    const envelope = await h.packet(JAVA_TRACE);
    assert.deepEqual(matchedOrder(envelope), ["java/src/main/java/com/example/Bar.java:7", "java/src/main/java/com/example/Main.java:5"]);
    assert.deepEqual(traceSymbols(envelope), ["java/src/main/java/com/example/Bar.java:Bar.run", "java/src/main/java/com/example/Main.java:Main.main"]);
    assert.equal(envelope.trace?.outsideWorkspace, 1, "Objects.requireNonNull is JDK code");
    assert.equal(envelope.trace?.unmatched, 1);
    const unmatched = envelope.trace?.frames.find((frame) => frame.match === "unmatched");
    assert.deepEqual(unmatched && { frame: unmatched.frame, line: unmatched.line }, { frame: "com/example/Missing.java", line: 12 });
    assert.ok(envelope.omitted.some((item) => item.item === "trace frame com/example/Missing.java:12" && /never proof of absence/u.test(item.reason)));
  } finally {
    await h.cleanup();
  }
});

test("frames under another workspace root, library folders and bare names resolve as the original CallSieve tests expect", () => {
  const parsed = parseStackTrace(
    [
      "Traceback (most recent call last):",
      '  File "/srv/app/src/auth/session.py", line 42, in resolve',
      "    at handleRedirect (src/net/redirect.ts:10:3)",
      "thread 'main' panicked at src/store/mod.rs:128:9",
      "    at com.example.Bar.run(Bar.java:88)",
      "    at file:///work/project/src/esm.mjs:3:7",
      "version 1.0 should not match",
      "  at Object.<anonymous> (/work/project/node_modules/x/index.js:1:1)",
    ].join("\n"),
  );
  assert.deepEqual(parsed.frames.map((frame) => `${frame.path}:${frame.line ?? ""}`), [
    "/srv/app/src/auth/session.py:42",
    "src/net/redirect.ts:10",
    "src/store/mod.rs:128",
    "com/example/Bar.java:88",
    "/work/project/src/esm.mjs:3",
    "/work/project/node_modules/x/index.js:1",
  ]);
  const resolved = matchStackFrames(parsed.frames, ["src/auth/session.py", "src/net/redirect.ts", "src/esm.mjs", "src/other.rs"], "/work/project");
  assert.deepEqual(
    resolved.map((frame) => frame.state),
    ["matched", "matched", "unmatched", "unmatched", "matched", "outside-workspace"],
  );
  assert.equal(resolved[0]!.file, 0);
  assert.equal(resolved[4]!.file, 2);
  // An absolute path elsewhere on disk that matches nothing is outside, not unmatched.
  assert.equal(matchStackFrames([{ path: "/other/project/main.go", line: 1 }], ["src/auth/session.py"], "/work/project")[0]!.state, "outside-workspace");
});
