// The offline test harness for extensions (specs/extension-test-harness.md): loads one extension
// in a host double, feeds it recorded events, tool calls and render requests from the extension's
// own test files, and checks its decisions and rendered output. No model, no session store, no
// network, nothing outside the extension folder.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { EXTENSION_EVENT_NAMES } from "@orvlet/core";
import { cloneJson } from "./error-log.js";
import { EXTENSION_NAME_PATTERN, readExtensionSourceFiles, type ExtensionCandidate } from "./discovery.js";
import { normalizeToolResult } from "./result-parsers.js";
import { EXTENSION_EVENT_TIMEOUT_MS, loadExtension, type LoadedExtension } from "./loader.js";
import { readInterception } from "./result-parsers.js";

export const EXTENSION_TEST_MAX_CASES = 500;
const WIDGET_TIMEOUT_MS = 5_000;

const objectSchema = z.record(z.string(), z.unknown());
const caseBase = { name: z.string().trim().min(1).max(200) };
const eventCaseSchema = z
  .object({
    ...caseBase,
    event: z.enum(EXTENSION_EVENT_NAMES as unknown as [string, ...string[]]),
    payload: objectSchema.default({}),
    expect: z
      .object({
        /** The handler blocks; the reason contains this text. */
        block: z.string().optional(),
        /** The handler rewrites the tool input to exactly this object. */
        input: objectSchema.optional(),
        /** The handler neither blocks nor rewrites. */
        none: z.literal(true).optional(),
      })
      .strict()
      .default({}),
  })
  .strict();
const toolCaseSchema = z
  .object({
    ...caseBase,
    tool: z.string().min(1).max(64),
    input: objectSchema.default({}),
    expect: z
      .object({
        isError: z.boolean().optional(),
        /** The result text contains this text. */
        content: z.string().optional(),
        /** The normalized result display equals this exactly. */
        display: z.unknown().optional(),
      })
      .strict()
      .default({}),
  })
  .strict();
const widgetCaseSchema = z
  .object({
    ...caseBase,
    widget: z.string().min(1).max(64),
    expect: z
      .object({
        title: z.string().optional(),
        /** The Markdown contains this text. */
        markdown: z.string().optional(),
        /** The Markdown equals this exactly. */
        snapshot: z.string().optional(),
      })
      .strict()
      .default({}),
  })
  .strict();
const caseSchema = z.union([eventCaseSchema, toolCaseSchema, widgetCaseSchema]);
const fileSchema = z.object({ cases: z.array(caseSchema).min(1).max(EXTENSION_TEST_MAX_CASES) }).strict();

type TestCase = z.infer<typeof caseSchema>;

export interface ExtensionTestCaseResult {
  file: string;
  name: string;
  passed: boolean;
  message?: string;
  durationMs: number;
}

export interface ExtensionTestReport {
  extension: string;
  /** Test files read, relative to the extension folder. */
  files: string[];
  loadError?: string;
  cases: ExtensionTestCaseResult[];
  passed: number;
  failed: number;
  /** What the extension logged and the errors it raised, in order. */
  logs: string[];
}

/** The extension at `path`: a folder with an index file, or a single `.ts`/`.js` file. */
async function candidateFor(path: string): Promise<ExtensionCandidate> {
  const real = await realpath(path);
  const info = await stat(real);
  if (info.isDirectory()) {
    for (const entry of ["index.ts", "index.mts", "index.js", "index.mjs"]) {
      try {
        const entryPath = await realpath(join(real, entry));
        return { id: `test:${basename(real)}`, name: safeName(basename(real)), source: "user", path: entryPath, folder: real };
      } catch {
        // Try the next entry name.
      }
    }
    throw new Error(`${path} has no index.ts or index.js.`);
  }
  return { id: `test:${basename(real)}`, name: safeName(basename(real, extname(real))), source: "user", path: real };
}

function safeName(name: string): string {
  const lowered = name.toLowerCase().replace(/[^a-z0-9_-]/gu, "-").replace(/^[^a-z0-9]+/u, "");
  return EXTENSION_NAME_PATTERN.test(lowered) ? lowered : "extension";
}

/** `tests/*.test.json` of a folder extension; `<name>.test.json` beside a single-file one. */
async function findTestFiles(candidate: ExtensionCandidate): Promise<string[]> {
  if (candidate.folder) {
    try {
      const names = (await readdir(join(candidate.folder, "tests"))).filter((name) => name.endsWith(".test.json")).sort();
      return names.map((name) => join(candidate.folder!, "tests", name));
    } catch {
      return [];
    }
  }
  const beside = join(dirname(candidate.path), `${basename(candidate.path, extname(candidate.path))}.test.json`);
  try {
    await stat(beside);
    return [beside];
  } catch {
    return [];
  }
}

function describeTarget(testCase: TestCase): string {
  if ("event" in testCase) return `event ${testCase.event}`;
  if ("tool" in testCase) return `tool ${testCase.tool}`;
  return `widget ${testCase.widget}`;
}

async function runCase(extension: LoadedExtension, testCase: TestCase): Promise<string | undefined> {
  const { registrations } = extension;
  if ("event" in testCase) {
    const handlers = registrations.events.filter((registration) => registration.event === testCase.event);
    if (handlers.length === 0) return `The extension registers no ${testCase.event} handler.`;
    let decision: ReturnType<typeof readInterception>;
    for (const handler of handlers) {
      const result = await extension.invoke("event", handler.handler, [cloneJson(testCase.payload)], EXTENSION_EVENT_TIMEOUT_MS);
      if (!result.ok) return `The ${testCase.event} handler failed: ${result.message}`;
      decision ??= testCase.event === "tool_call" ? readInterception(result.value) : undefined;
    }
    const expect = testCase.expect;
    if (expect.block !== undefined) {
      if (!decision || !("block" in decision) || !decision.block) return "Expected the handler to block the call; it did not.";
      if (!decision.block.includes(expect.block)) return `Expected the block reason to contain "${expect.block}"; it was "${decision.block}".`;
    }
    if (expect.input !== undefined) {
      if (!decision || !("input" in decision) || !decision.input) return "Expected the handler to rewrite the input; it did not.";
      if (!isDeepStrictEqual(decision.input, expect.input)) return `Expected the input ${JSON.stringify(expect.input)}; got ${JSON.stringify(decision.input)}.`;
    }
    if (expect.none && decision) return `Expected no decision; the handler returned ${JSON.stringify(decision)}.`;
    return undefined;
  }
  if ("tool" in testCase) {
    const tool = registrations.tools.find((registration) => registration.name === testCase.tool);
    if (!tool) return `The extension registers no tool ${testCase.tool}.`;
    const controller = new AbortController();
    const folder = extension.candidate.folder ?? dirname(extension.candidate.path);
    // The same context shape a task passes, with the extension folder as the workspace and a test session id.
    const context = { cwd: folder, workspaceRoot: folder, sessionId: "extension-test", signal: controller.signal, log: () => undefined };
    const result = await extension.invoke(
      "tool",
      tool.handler,
      [cloneJson(testCase.input), context],
      tool.timeoutMs,
      controller.signal,
    );
    const normalized = result.ok
      ? normalizeToolResult(result.value)
      : { isError: true, content: `Extension tool failed: ${result.message}` };
    const expect = testCase.expect;
    if (expect.isError !== undefined && normalized.isError !== expect.isError) {
      return `Expected isError ${expect.isError}; got ${normalized.isError} (${normalized.content.slice(0, 300)}).`;
    }
    if (expect.content !== undefined && !normalized.content.includes(expect.content)) {
      return `Expected the result to contain "${expect.content}"; it was "${normalized.content.slice(0, 300)}".`;
    }
    if (expect.display !== undefined) {
      const display = "display" in normalized ? normalized.display : undefined;
      if (!isDeepStrictEqual(cloneJson(display), expect.display)) {
        return `Expected the display ${JSON.stringify(expect.display)}; got ${JSON.stringify(display ?? null)}.`;
      }
    }
    return undefined;
  }
  const widget = registrations.widgets.find((registration) => registration.name === testCase.widget);
  if (!widget) return `The extension registers no widget ${testCase.widget}.`;
  const folder = extension.candidate.folder ?? dirname(extension.candidate.path);
  const result = await extension.invoke<unknown>("widget", widget.handler, [{ cwd: folder, workspaceRoot: folder, log: () => undefined }], WIDGET_TIMEOUT_MS);
  if (!result.ok) return `The widget failed: ${result.message}`;
  const value = result.value;
  const record = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as { title?: unknown; markdown?: unknown }) : undefined;
  const markdown = typeof value === "string" ? value : typeof record?.markdown === "string" ? record.markdown : undefined;
  if (markdown === undefined) return "The widget returned no Markdown.";
  const title = typeof record?.title === "string" && record.title.trim() ? record.title.trim() : widget.name;
  const expect = testCase.expect;
  if (expect.title !== undefined && title !== expect.title) return `Expected the title "${expect.title}"; it was "${title}".`;
  if (expect.markdown !== undefined && !markdown.includes(expect.markdown)) return `Expected the Markdown to contain "${expect.markdown}".`;
  if (expect.snapshot !== undefined && markdown !== expect.snapshot) return `The Markdown differs from the snapshot: ${JSON.stringify(markdown.slice(0, 300))}.`;
  return undefined;
}

/** Runs every test file of the extension at `path` and reports each case. Never throws for a failing case. */
export async function runExtensionTests(input: { path: string }): Promise<ExtensionTestReport> {
  const candidate = await candidateFor(input.path);
  const root = candidate.folder ?? dirname(candidate.path);
  const report: ExtensionTestReport = { extension: candidate.name, files: [], cases: [], passed: 0, failed: 0, logs: [] };
  const testFiles = await findTestFiles(candidate);
  report.files = testFiles.map((file) => relative(root, file));
  const parsedFiles: Array<{ file: string; cases: TestCase[] }> = [];
  for (const file of testFiles) {
    const name = relative(root, file);
    let parsed: z.infer<typeof fileSchema>;
    try {
      parsed = fileSchema.parse(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      report.cases.push({ file: name, name: "(test file)", passed: false, message: `The test file is invalid: ${error instanceof Error ? error.message.slice(0, 500) : String(error)}`, durationMs: 0 });
      continue;
    }
    parsedFiles.push({ file: name, cases: parsed.cases });
  }
  const sources = await readExtensionSourceFiles(candidate);
  const loaded = await loadExtension(
    candidate,
    sources,
    {
      recordError: (phase, message) => report.logs.push(`error (${phase}): ${message}`),
      log: (message) => report.logs.push(message),
    },
    { test: true },
  );
  if (!loaded.ok) {
    report.loadError = loaded.message;
  } else {
    try {
      for (const { file, cases } of parsedFiles) {
        for (const testCase of cases) {
          const startedAt = Date.now();
          let message: string | undefined;
          try {
            message = await runCase(loaded.extension, testCase);
          } catch (error) {
            message = `${describeTarget(testCase)}: ${error instanceof Error ? error.message : String(error)}`;
          }
          report.cases.push({ file, name: testCase.name, passed: message === undefined, ...(message ? { message } : {}), durationMs: Date.now() - startedAt });
        }
      }
    } finally {
      loaded.extension.dispose();
    }
  }
  report.passed = report.cases.filter((entry) => entry.passed).length;
  report.failed = report.cases.length - report.passed + (report.loadError ? 1 : 0);
  return report;
}

/** Plain-text report lines for the CLI and Settings. */
export function formatExtensionTestReport(report: ExtensionTestReport): string {
  const lines = [`Extension ${report.extension}: ${report.files.length} test file(s)`];
  if (report.loadError) lines.push(`  FAIL  loading: ${report.loadError}`);
  for (const entry of report.cases) {
    lines.push(`  ${entry.passed ? "PASS" : "FAIL"}  ${entry.file} › ${entry.name}${entry.message ? `\n        ${entry.message}` : ""}`);
  }
  if (report.files.length === 0) lines.push("  No tests found (tests/*.test.json, or <name>.test.json beside a single-file extension).");
  lines.push(`${report.passed} passed, ${report.failed} failed`);
  return `${lines.join("\n")}\n`;
}
