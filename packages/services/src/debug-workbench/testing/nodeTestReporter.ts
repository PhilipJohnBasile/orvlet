// The Orvlet reporter for `node --test` (specs/test-explorer.md, "Runner"). It is written to
// `<data root>/debug-workbench/node-test-reporter.mjs` and passed with `--test-reporter`. Each
// runner event becomes one line `<marker><json>` on stdout, so other output is never mistaken
// for a result.

export const REPORTER_LINE_MARKER = "\u001eORVLET-TEST ";
export const REPORTER_FILE_NAME = "node-test-reporter.mjs";
/** Changes whenever the source below changes, so an old copy on disk is replaced. */
export const REPORTER_VERSION = 2;

export const NODE_TEST_REPORTER_SOURCE = `// Orvlet Test Explorer reporter v${REPORTER_VERSION} (generated; see specs/test-explorer.md).
import { inspect } from "node:util";

const MARKER = ${JSON.stringify(REPORTER_LINE_MARKER)};
const TEXT = 4096;
const STACK = 8192;

function cut(text, limit) {
  if (typeof text !== "string") return undefined;
  return text.length > limit ? text.slice(0, limit) + "…" : text;
}

function show(value) {
  if (value === undefined) return undefined;
  try {
    return cut(typeof value === "string" ? JSON.stringify(value) : inspect(value, { depth: 4, breakLength: 100 }), TEXT);
  } catch {
    return undefined;
  }
}

function failure(error) {
  if (!error) return undefined;
  const cause = error.cause && typeof error.cause === "object" ? error.cause : undefined;
  const source = error.failureType === "testCodeFailure" && cause ? cause : cause ?? error;
  const out = { message: cut(String(source.message ?? error.message ?? "Test failed"), TEXT) ?? "Test failed" };
  if (source && "expected" in source) out.expected = show(source.expected);
  if (source && "actual" in source) out.actual = show(source.actual);
  const stack = cut(typeof source.stack === "string" ? source.stack : undefined, STACK);
  if (stack) out.stack = stack;
  if (error.failureType) out.failureType = error.failureType;
  return out;
}

// Names of the enclosing suites per file: "test:start" arrives in declaration order next to the
// result; "test:dequeue" arrives live when a test begins (used to show it as running).
function track(stacks, data) {
  const stack = stacks.get(data.file ?? "") ?? [];
  stack.length = data.nesting ?? 0;
  stack.push(String(data.name));
  stacks.set(data.file ?? "", stack);
  return [...stack];
}

export default async function* orvletReporter(source) {
  const stacks = new Map();
  const live = new Map();
  const pathOf = (data) => {
    const stack = stacks.get(data.file ?? "") ?? [];
    return [...stack.slice(0, data.nesting ?? 0), String(data.name)];
  };
  for await (const event of source) {
    const data = event.data ?? {};
    let line;
    switch (event.type) {
      case "test:start":
        if (data.name !== data.file) track(stacks, data);
        break;
      case "test:dequeue": {
        if (data.name === data.file || data.file === undefined) break;
        line = { kind: "start", file: data.file, line: data.line, namePath: track(live, data) };
        break;
      }
      case "test:pass":
      case "test:fail": {
        if (data.name === data.file) break;
        const details = data.details ?? {};
        line = {
          kind: event.type === "test:pass" ? "pass" : "fail",
          file: data.file,
          line: data.line,
          namePath: pathOf(data),
          suite: details.type === "suite",
          durationMs: typeof details.duration_ms === "number" ? details.duration_ms : undefined,
          skip: data.skip !== undefined && data.skip !== false,
          todo: data.todo !== undefined && data.todo !== false,
          failure: event.type === "test:fail" ? failure(details.error) : undefined,
        };
        break;
      }
      case "test:stdout":
      case "test:stderr":
        line = { kind: "output", text: cut(String(data.message ?? ""), TEXT) };
        break;
      case "test:coverage": {
        const totals = data.summary?.totals;
        if (totals) {
          line = {
            kind: "coverage",
            linesPct: totals.coveredLinePercent,
            branchesPct: totals.coveredBranchPercent,
            functionsPct: totals.coveredFunctionPercent,
            coveredLines: totals.coveredLineCount,
            totalLines: totals.totalLineCount,
          };
        }
        break;
      }
      default:
        break;
    }
    if (line) yield MARKER + JSON.stringify(line) + "\\n";
  }
}
`;
