// Generates the content-aware reduction corpus (specs/local-model-agent-aids.md, "Content-aware
// reduced view"). Each fixture mixes deterministic noise with hand-written critical lines; the
// critical lines are listed in expected.json by hand, independently of the reducer's own patterns.
// Run with: node apps/orvlet-cli/packages/core/test/fixtures/tool-output-reduction/generate.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const expected = {};
let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (list) => list[Math.floor(rand() * list.length)];

function write(name, kind, lines, mustSurvive, extra = {}) {
  writeFileSync(join(here, name), `${lines.join("\n")}\n`);
  for (const line of mustSurvive) {
    if (!lines.includes(line)) throw new Error(`${name}: expected line is not in the fixture: ${line}`);
  }
  expected[name] = { kind, mustSurvive, ...extra };
}

// 1. Jest run: two failing tests with stack traces among 1,200 passing lines.
{
  const lines = ["> web@1.0.0 test", "> jest --ci", ""];
  const must = [];
  for (let i = 0; i < 600; i += 1) {
    lines.push(`PASS src/components/widget${i}.test.tsx`);
    lines.push(`  ✓ renders widget ${i} (${Math.floor(rand() * 40)} ms)`);
    if (i === 211) {
      const block = [
        "FAIL src/api/client.test.ts",
        "  ● ApiClient › retries a 503 once",
        "    expect(received).toBe(expected) // Object.is equality",
        "    Expected: 2",
        "    Received: 1",
        "      at Object.<anonymous> (src/api/client.test.ts:88:21)",
        "      at processTicksAndRejections (node:internal/process/task_queues:95:5)",
      ];
      lines.push(...block);
      must.push(block[0], block[1], block[5], block[6]);
    }
    if (i === 487) {
      const block = [
        "FAIL src/store/cart.test.ts",
        "  ● Cart › totals › rounds to cents",
        "    TypeError: Cannot read properties of undefined (reading 'price')",
        "      at total (src/store/cart.ts:41:30)",
        "      at Object.<anonymous> (src/store/cart.test.ts:19:12)",
      ];
      lines.push(...block);
      must.push(...block.filter((line) => !line.includes("● Cart")), block[1]);
    }
  }
  lines.push("", "Test Suites: 2 failed, 598 passed, 600 total", "Tests:       2 failed, 598 passed, 600 total", "Time:        41.2 s");
  must.push("Test Suites: 2 failed, 598 passed, 600 total", "Tests:       2 failed, 598 passed, 600 total");
  write("jest-failures.log", "log", lines, must);
}

// 2. pytest with a Python traceback.
{
  const lines = ["============================= test session starts ==============================", "platform darwin -- Python 3.12.4, pytest-8.2.0"];
  for (let i = 0; i < 900; i += 1) lines.push(`tests/test_module_${i}.py::test_case_${i} PASSED${" ".repeat(30)}[${Math.floor((i / 900) * 100)}%]`);
  const tb = [
    "Traceback (most recent call last):",
    '  File "/srv/app/jobs/import.py", line 120, in run',
    "    rows = parse(payload)",
    '  File "/srv/app/jobs/parse.py", line 33, in parse',
    "    return json.loads(text)",
    "json.decoder.JSONDecodeError: Expecting value: line 1 column 1 (char 0)",
  ];
  lines.splice(400, 0, ...tb);
  const failing = [
    "tests/test_import.py::test_import_bad_payload FAILED                     [ 44%]",
    "E       AssertionError: assert 3 == 4",
    "FAILED tests/test_import.py::test_import_bad_payload - AssertionError: assert 3 == 4",
  ];
  lines.splice(700, 0, failing[0], "    def test_import_bad_payload():", "        assert count() == 4", failing[1]);
  lines.push(failing[2], "========================= 1 failed, 899 passed in 12.31s =========================");
  write("pytest-traceback.log", "log", lines, [...tb, ...failing, "========================= 1 failed, 899 passed in 12.31s ========================="]);
}

// 3. cargo build with compiler errors and a panic backtrace, ANSI-coloured.
{
  const lines = [];
  for (let i = 0; i < 700; i += 1) lines.push(`   Compiling crate-${i} v0.${i % 9}.${i % 13}`);
  const errors = [
    "\u001b[1m\u001b[31merror[E0308]\u001b[0m\u001b[1m: mismatched types\u001b[0m",
    "  --> src/engine/kv.rs:212:17",
    "\u001b[1m\u001b[31merror\u001b[0m: could not compile `engine` (lib) due to 1 previous error",
    "thread 'main' panicked at src/main.rs:14:5:",
    "stack backtrace:",
    "   0: rust_begin_unwind",
    "   1: core::panicking::panic_fmt",
    "             at /rustc/abc/library/core/src/panicking.rs:72:14",
  ];
  lines.splice(350, 0, ...errors.slice(0, 2), "   |", "212 |     let n: u32 = value;", "   |                  ^^^^^ expected `u32`, found `u64`");
  lines.push(errors[2], ...errors.slice(3));
  write("cargo-errors.log", "log", lines, errors);
}

// 4. go test panic with goroutine stack.
{
  const lines = [];
  for (let i = 0; i < 800; i += 1) lines.push(`=== RUN   TestHandler/case_${i}`, `--- PASS: TestHandler/case_${i} (0.00s)`);
  const block = [
    "--- FAIL: TestHandler/case_513 (0.01s)",
    "panic: runtime error: index out of range [3] with length 3 [recovered]",
    "goroutine 37 [running]:",
    "\t/usr/local/go/src/testing/testing.go:1631 +0x24a",
    "example.com/svc/handler.(*Router).match(...)",
    "\t/src/svc/handler/router.go:88 +0x1c4",
    "FAIL\texample.com/svc/handler\t0.412s",
  ];
  lines.splice(1027, 0, ...block);
  write("go-panic.log", "log", lines, block.filter((line) => line !== "example.com/svc/handler.(*Router).match(...)"));
}

// 5. git diff: source changes, a lockfile and many unchanged context lines.
{
  const lines = [];
  const headers = [];
  for (let f = 0; f < 14; f += 1) {
    const path = f === 6 ? "pnpm-lock.yaml" : `src/module${f}/index.ts`;
    lines.push(`diff --git a/${path} b/${path}`, `index ${f}a1b2c3..${f}d4e5f6 100644`, `--- a/${path}`, `+++ b/${path}`);
    const hunks = f === 6 ? 30 : 4;
    for (let h = 0; h < hunks; h += 1) {
      const start = 10 + h * 60;
      const ctx = 12;
      const header = `@@ -${start},${ctx * 2 + 2} +${start},${ctx * 2 + 3} @@ export function file${f}part${h}() {`;
      lines.push(header);
      headers.push(header);
      for (let c = 0; c < ctx; c += 1) lines.push(`   const unchanged${c} = compute(${c}); // ${"pad ".repeat(6)}`);
      lines.push(`-  return legacy${h}(input);`, `-  // removed ${h}`, `+  return modern${h}(input, options);`, `+  // added ${h}`, `+  log("migrated ${h}");`);
      for (let c = 0; c < ctx; c += 1) lines.push(`   const tail${c} = finish(${c});`);
    }
  }
  write("source-and-lockfile.diff", "diff", lines, [], { hunkHeaders: headers.length });
}

// 6. ripgrep hits across files.
{
  const lines = [];
  for (let f = 0; f < 60; f += 1) {
    const hits = f % 7 === 0 ? 120 : 6;
    for (let h = 0; h < hits; h += 1) lines.push(`packages/app/src/feature${f}/file${f}.ts:${h * 3 + 1}:  const value${h} = useConfig("feature.${f}.${h}");`);
  }
  write("ripgrep-hits.txt", "search", lines, [], { files: 60 });
}

// 7. JSON API results: error rows and a latency outlier among 1,500 rows.
{
  const rows = [];
  for (let i = 0; i < 1500; i += 1) {
    rows.push({ id: `req-${i}`, route: pick(["/a", "/b", "/c"]), status: 200, latencyMs: 40 + Math.floor(rand() * 20), region: "us-east" });
  }
  rows[17] = { ...rows[17], status: 503, error: "upstream connect error or disconnect/reset before headers" };
  rows[1199] = { ...rows[1199], status: 500, error: "TypeError: Cannot read properties of null (reading 'id')" };
  rows[1400] = { ...rows[1400], latencyMs: 98_000 };
  writeFileSync(join(here, "api-results.json"), `${JSON.stringify({ total: rows.length, items: rows }, null, 1)}\n`);
  expected["api-results.json"] = {
    kind: "json-table",
    mustSurviveText: [
      "upstream connect error or disconnect/reset before headers",
      "TypeError: Cannot read properties of null (reading 'id')",
      "latencyMs=98000",
    ],
  };
}

// 8. Malformed JSON (cut off) with an error message inside: reduced as text/log, error kept.
{
  const body = JSON.stringify(Array.from({ length: 1500 }, (_, i) => ({ id: i, ok: true, note: "fine" })), null, 1);
  const lines = body.slice(0, body.length - 400).split("\n");
  const errorLine = '  "error": "FATAL: connection terminated unexpectedly",';
  lines.splice(900, 0, errorLine);
  write("malformed.json", "log", lines, [errorLine]);
}

writeFileSync(join(here, "expected.json"), `${JSON.stringify(expected, null, 2)}\n`);
