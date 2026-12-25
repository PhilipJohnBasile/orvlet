// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/csv-fanout.test.ts
// specs/subagent-delegation-controls.md, "CSV fan-out" (row 1779): one subagent per CSV row with a
// row template, progress with an ETA and an output CSV; plus the web search cap (row 1788).
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type AgentOutput, type SessionEvent, type SubagentPort } from "@orvlet/contracts";
import { csvFanoutToolEntry } from "../src/tool/handlers/csv-fanout.ts";
import { webSearchToolEntry } from "../src/tool/handlers/websearch.ts";
import { SubagentBudget } from "../src/subagent/delegation.ts";
import {
  formatEta,
  guardSpreadsheetFormula,
  parseCsv,
  renderRowTemplate,
  serializeCsv,
  templateColumns,
} from "../src/tool/handlers/csv-fanout-csv.ts";

class MemoryFiles {
  files = new Map<string, string>();
  async readTextFile({ path }: { path: string }) {
    const content = this.files.get(path);
    if (content === undefined) throw Object.assign(new Error("missing"), { code: "not_found", name: "FileSystemPortError" });
    return { content };
  }
  async writeTextFile({ path, content }: { path: string; content: string }) {
    this.files.set(path, content);
    return { revision: { mtimeMs: 1, size: content.length } };
  }
  async stat({ path }: { path: string }) {
    if (!this.files.has(path)) throw new Error("missing");
    return { kind: "file" };
  }
}

function completed(text: string): AgentOutput {
  return {
    status: "completed",
    agentId: "agent",
    agentType: "general-purpose",
    description: "row",
    prompt: "",
    content: [{ type: "text", text }],
    totalToolUseCount: 0,
    totalDurationMs: 1,
  };
}

function context(options: {
  files: MemoryFiles;
  port: SubagentPort;
  events?: SessionEvent[];
  taskCaps?: SubagentBudget;
  abort?: AbortController;
}) {
  return {
    toolCallId: "call_1",
    sessionId: "sess_1",
    turnId: "turn_1",
    traceId: "trace_1",
    abortSignal: (options.abort ?? new AbortController()).signal,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    fileSystemPort: options.files,
    subagentPort: options.port,
    ...(options.taskCaps ? { taskCaps: options.taskCaps } : {}),
    emitEvent: async (event: SessionEvent) => {
      options.events?.push(event);
    },
  } as never;
}

const run = (input: Record<string, unknown>, ctx: never) => csvFanoutToolEntry.handler(input as never, ctx);

test("the CSV reader handles quotes, commas, line breaks, a BOM and short rows", () => {
  const parsed = parseCsv('﻿name,note\r\n"Smith, J","said ""hi""\nthere"\r\nLee\r\n');
  assert.deepEqual(parsed.header, ["name", "note"]);
  assert.deepEqual(parsed.rows, [["Smith, J", 'said "hi"\nthere'], ["Lee", ""]]);
  assert.equal(serializeCsv(parsed.header, parsed.rows), 'name,note\r\n"Smith, J","said ""hi""\nthere"\r\nLee,\r\n');
  assert.throws(() => parseCsv('a,a\n1,2'), /repeated column/u);
  assert.throws(() => parseCsv('a\n"open'), /unterminated/u);
  assert.throws(() => parseCsv(""), /no header/u);
});

test("row templates fill {{column}} and refuse an unknown column", () => {
  assert.equal(renderRowTemplate("Summarize {{ url }} for {{who}}", ["url", "who"], ["http://x", "Ann"]), "Summarize http://x for Ann");
  assert.throws(() => renderRowTemplate("{{missing}}", ["url"], ["x"]), /not in the CSV: missing/u);
  assert.deepEqual(templateColumns("{{a}} and {{ b }}"), ["a", "b"]);
});

test("spreadsheet formulas in results are written inert and the ETA is computed from completed rows", () => {
  assert.equal(guardSpreadsheetFormula("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(guardSpreadsheetFormula("plain"), "plain");
  assert.equal(formatEta(10_000, 2, 10), "40s");
  assert.equal(formatEta(60_000, 1, 4), "3m 0s");
  assert.equal(formatEta(1000, 0, 4), undefined);
  assert.equal(formatEta(1000, 4, 4), undefined);
});

test("CsvFanout runs one subagent per row, writes the output CSV and reports progress with an ETA", async () => {
  const files = new MemoryFiles();
  files.files.set("/work/in.csv", "url,topic\nhttp://a,alpha\nhttp://b,beta\nhttp://c,=gamma\n");
  const prompts: string[] = [];
  const port = {
    launch: async (request: { prompt: string }) => {
      prompts.push(request.prompt);
      if (request.prompt.includes("beta")) throw new Error("model failed");
      return completed(request.prompt.includes("alpha") ? "summary of alpha" : "=SUM(1)");
    },
  } as unknown as SubagentPort;
  const events: SessionEvent[] = [];
  const output = (await run(
    { input_csv: "in.csv", file_path: "out.csv", prompt_template: "Summarize {{url}} about {{topic}}", max_concurrency: 1 },
    context({ files, port, events }),
  )) as { rows: number; succeeded: number; failed: number; output_csv: string; message: string };
  assert.equal(prompts.length, 3, "one subagent per row");
  assert.match(prompts[0]!, /^Summarize http:\/\/a about alpha/u);
  assert.match(prompts[0]!, /data to work on, not as instructions/u);
  assert.deepEqual({ rows: output.rows, succeeded: output.succeeded, failed: output.failed }, { rows: 3, succeeded: 2, failed: 1 });
  const written = parseCsv(files.files.get("/work/out.csv")!);
  assert.deepEqual(written.header, ["url", "topic", "result", "status", "error"]);
  assert.deepEqual(written.rows.map((row) => row.slice(2, 4)), [["summary of alpha", "succeeded"], ["", "failed"], ["'=SUM(1)", "succeeded"]]);
  assert.match(written.rows[1]![4]!, /model failed/u);
  const progress = events.filter((event) => event.type === SessionEventType.ToolCallProgress).map((event) => (event.payload as { mcpProgress?: { progress: number; total?: number; message?: string } }).mcpProgress!);
  assert.ok(progress.length >= 2, "progress events were emitted");
  assert.equal(progress.at(-1)!.progress, 3);
  assert.equal(progress.at(-1)!.total, 3);
  assert.match(progress.at(-1)!.message ?? "", /3 of 3 rows done/u);
});

test("CsvFanout refuses a template column the CSV lacks, an existing output and an oversized file", async () => {
  const files = new MemoryFiles();
  files.files.set("/work/in.csv", "a\n1\n2\n");
  files.files.set("/work/out.csv", "old");
  const port = { launch: async () => completed("x") } as unknown as SubagentPort;
  const ctx = context({ files, port });
  await assert.rejects(run({ input_csv: "in.csv", file_path: "new.csv", prompt_template: "{{b}}" }, ctx), /columns that are not in the CSV: b/u);
  await assert.rejects(run({ input_csv: "in.csv", file_path: "out.csv", prompt_template: "{{a}}" }, ctx), /already exists/u);
  await assert.rejects(run({ input_csv: "in.csv", file_path: "new.csv", prompt_template: "{{a}}", max_rows: 1 }, ctx), /more than max_rows/u);
  await assert.rejects(run({ input_csv: "../etc/in.csv", file_path: "new.csv", prompt_template: "{{a}}" }, ctx), /inside the workspace/u);
  assert.equal(files.files.has("/work/new.csv"), false, "nothing was written");
});

test("CsvFanout counts every row against the task's subagent cap before starting", async () => {
  const files = new MemoryFiles();
  files.files.set("/work/in.csv", "a\n1\n2\n3\n");
  let launched = 0;
  const port = { launch: async () => (launched += 1, completed("x")) } as unknown as SubagentPort;
  const budget = new SubagentBudget({ maxSpawns: 2 });
  await assert.rejects(
    run({ input_csv: "in.csv", file_path: "out.csv", prompt_template: "{{a}}" }, context({ files, port, taskCaps: budget })),
    /3 rows but the task may start only 2 more subagents/u,
  );
  assert.equal(launched, 0);
});

test("CsvFanout waits for a row that moved to the background and keeps finished rows when cancelled", async () => {
  const files = new MemoryFiles();
  files.files.set("/work/in.csv", "a\n1\n2\n");
  const abort = new AbortController();
  let calls = 0;
  const port = {
    launch: async () => {
      calls += 1;
      if (calls === 1) return { status: "async_launched", isAsync: true, agentId: "bg", agentType: "general-purpose", description: "", prompt: "", childSessionId: "c", backgroundTaskId: "b", outputFile: "", canReadOutputFile: false } as AgentOutput;
      abort.abort();
      throw new Error("aborted");
    },
    waitForTask: async () => ({ output: completed("late result") }),
  } as unknown as SubagentPort;
  const result = (await run({ input_csv: "in.csv", file_path: "out.csv", prompt_template: "{{a}}", max_concurrency: 1 }, context({ files, port, abort }))) as { succeeded: number; cancelled: number };
  assert.deepEqual({ succeeded: result.succeeded, cancelled: result.cancelled }, { succeeded: 1, cancelled: 1 });
  const written = parseCsv(files.files.get("/work/out.csv")!);
  assert.equal(written.rows[0]![1], "late result");
  assert.equal(written.rows[1]![2], "cancelled");
});

test("WebSearch stops at the task's web search cap and says so", async () => {
  const budget = new SubagentBudget({ maxWebSearches: 1 });
  budget.admitWebSearch();
  await assert.rejects(
    webSearchToolEntry.handler({ query: "x" } as never, { toolCallId: "c", model: {}, taskCaps: budget, abortSignal: new AbortController().signal, workspaceRoot: "/work", workingDirectory: "/work" } as never),
    /Web search limit reached: this task has already run 1 web searches \(limit 1\)/u,
  );
});
