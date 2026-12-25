import { renderDocumentComparisonArtifactMarkdown, readDocumentComparisonSources, isSafeDocumentComparisonSourcePath } from "../packages/shared/src/document-comparison.ts";
import assert from "node:assert/strict";
import {
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
  link,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletWorkspaceGenerateTextResult } from "../packages/shared/src/orvlet-protocol/index.ts";
import {
  DOCUMENT_COMPARISON_CELL_MAX_CHARS,
  DOCUMENT_COMPARISON_MAX_FILE_BYTES,
  documentComparisonTool,
  parseDocumentComparisonAnswer,
  parseDocumentComparisonColumns,
  renderDocumentComparisonCsv,
  renderDocumentComparisonMarkdown,
  type DocumentComparisonRow,
} from "../packages/shared/src/document-comparison.ts";
import type { CreateDocumentComparisonServiceOptions } from "../packages/services/src/document-comparison/documentComparisonService.js";
import { RemoteServiceAccess } from "../packages/client/src/remoteServiceAccess.ts";
import {
  createDocumentComparisonService,
  readDocumentComparisonFile,
} from "../packages/services/src/document-comparison/documentComparisonService.js";
import type { KnowledgePdfExtractor } from "../packages/services/src/knowledge/knowledgePdf.js";

const selection = { providerId: "local", modelId: "example-model" };
const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as CreateDocumentComparisonServiceOptions["logger"];

async function withDirectory<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-document-comparison-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function modelResult(input: unknown, text = ""): OrvletWorkspaceGenerateTextResult {
  return {
    text,
    selection,
    toolCalls: [{ id: "record-row-1", name: "record_row", input }],
  };
}

test("columns, record_row schema and model answers use the chosen order and bounded strings", () => {
  const columns = parseDocumentComparisonColumns(" Price \nprice, Term, Renewal date ");
  assert.deepEqual(columns, ["Price", "Term", "Renewal date"]);
  assert.deepEqual(Object.keys(documentComparisonTool(columns).inputSchema.properties as object), [
    "c1",
    "c2",
    "c3",
  ]);
  assert.deepEqual(documentComparisonTool(columns).inputSchema.required, ["c1", "c2", "c3"]);
  assert.equal(documentComparisonTool(columns).inputSchema.additionalProperties, false);

  const values = parseDocumentComparisonAnswer(
    modelResult({ c1: "  $120  ", c2: "annual", c3: "r".repeat(500) }),
    columns,
  );
  assert.deepEqual(values, ["$120", "annual", "r".repeat(DOCUMENT_COMPARISON_CELL_MAX_CHARS)]);
  assert.deepEqual(
    parseDocumentComparisonAnswer(
      { ...modelResult({}), toolCalls: undefined, text: '{"c1":"a","c2":"b","c3":"c"}' },
      columns,
    ),
    ["a", "b", "c"],
  );
  assert.throws(
    () => parseDocumentComparisonAnswer(modelResult({ c1: "missing" }), columns),
    /did not return a row/u,
  );
  assert.throws(
    () =>
      parseDocumentComparisonAnswer(
        modelResult({ c1: "a", c2: "b", c3: "c", extra: "x" }),
        columns,
      ),
    /did not return a row/u,
  );
});

test("remote Host service access exposes the document-comparison channel", async () => {
  const calls: Array<{ channel: string; command: string }> = [];
  const remoteServices = new RemoteServiceAccess({
    getChannel(channel: string) {
      return {
        async call(command: string) {
          calls.push({ channel, command });
          return { available: true };
        },
        listen() {
          return (() => {}) as never;
        },
      };
    },
  } as never);
  assert.deepEqual(await remoteServices.documentComparisonService?.getAvailability(), {
    available: true,
  });
  assert.deepEqual(calls, [{ channel: "documentComparisons", command: "getAvailability" }]);
});

test("CSV quotes RFC 4180 delimiters and guards spreadsheet formulas; Markdown escapes cells", () => {
  const rows: DocumentComparisonRow[] = [
    { filePath: "Vendor, One.pdf", status: "done", values: ["=1+1", "A, B", "line one\nline two"] },
    { filePath: "second.md", status: "error", values: ["", "", ""], error: "Model failed" },
  ];
  const csv = renderDocumentComparisonCsv(["Formula", "Name", "Notes"], rows);
  assert.equal(csv.split("\r\n")[0], "File,Formula,Name,Notes,Status");
  assert.match(csv, /"Vendor, One\.pdf",'=1\+1,"A, B","line one\nline two",Complete/u);
  assert.match(csv, /second\.md,,,,Error: Model failed/u);

  const markdown = renderDocumentComparisonMarkdown(
    ["Name", "Notes"],
    [
      { filePath: "doc|one.md", status: "done", values: ["A|B", "first\nsecond"] },
      { filePath: "bad.md", status: "error", values: ["", ""], error: "Model failed" },
      { filePath: "large.txt", status: "done", values: ["", ""], truncated: true },
    ],
  );
  assert.match(markdown, /doc\\\|one\.md/u);
  assert.match(markdown, /A\\\|B/u);
  assert.match(markdown, /first\\nsecond/u);
  assert.match(markdown, /Error: Model failed/u);
  assert.match(markdown, /Only the first 60,000 characters were read\./u);
});

test("Host reads in-project UTF-8 and Office files and refuses escaped, secret, linked and binary inputs", async () => {
  await withDirectory(async (workspacePath) => {
    const outside = join(workspacePath, "..", "outside.txt");
    await writeFile(join(workspacePath, "notes.txt"), "project note", "utf8");
    await writeFile(join(workspacePath, ".env"), "TOKEN=private", "utf8");
    await writeFile(join(workspacePath, "binary.txt"), Buffer.from([65, 0, 66]));
    await writeFile(join(workspacePath, "budget.docx"), Buffer.from([80, 75, 1, 2]));
    await writeFile(outside, "outside");
    await symlink(outside, join(workspacePath, "outside-link.txt"));
    await link(join(workspacePath, ".env"), join(workspacePath, "alias.txt"));

    const text = await readDocumentComparisonFile({ workspacePath, filePath: "notes.txt" });
    assert.equal(text.text, "project note");
    assert.equal(text.filePath, "notes.txt");
    assert.equal(text.truncated, false);
    assert.equal(
      (
        await readDocumentComparisonFile({
          workspacePath,
          filePath: join(workspacePath, "notes.txt"),
        })
      ).text,
      "project note",
    );

    let officeKind = "";
    const office = await readDocumentComparisonFile({
      workspacePath,
      filePath: "budget.docx",
      extractOffice: async (_bytes, kind) => {
        officeKind = kind;
        return "extracted office text";
      },
    });
    assert.equal(officeKind, "docx");
    assert.equal(office.text, "extracted office text");

    await assert.rejects(
      readDocumentComparisonFile({ workspacePath, filePath: "../outside.txt" }),
      /inside the current project/u,
    );
    await assert.rejects(
      readDocumentComparisonFile({ workspacePath, filePath: outside }),
      /inside the current project/u,
    );
    await assert.rejects(
      readDocumentComparisonFile({ workspacePath, filePath: "outside-link.txt" }),
      /inside the current project/u,
    );
    await assert.rejects(
      readDocumentComparisonFile({ workspacePath, filePath: ".env" }),
      /may contain secrets/u,
    );
    await assert.rejects(
      readDocumentComparisonFile({ workspacePath, filePath: "alias.txt" }),
      /may contain secrets/u,
    );
    await assert.rejects(
      readDocumentComparisonFile({ workspacePath, filePath: "binary.txt" }),
      /Not a text document/u,
    );
    const largePath = join(workspacePath, "large.txt");
    const large = await open(largePath, "w");
    try {
      await large.truncate(DOCUMENT_COMPARISON_MAX_FILE_BYTES + 1);
    } finally {
      await large.close();
    }
    await assert.rejects(
      readDocumentComparisonFile({ workspacePath, filePath: "large.txt" }),
      /larger than 20 MiB/u,
    );
  });
});

test("Host extraction passes the selected model, privacy-path request, source text and schema; cancel routes the operation", async () => {
  await withDirectory(async (workspacePath) => {
    await writeFile(join(workspacePath, "quote.txt"), "The annual price is $120.", "utf8");
    const calls: Array<Record<string, unknown>> = [];
    let cancelled: Record<string, unknown> | undefined;
    const agent = {
      async generateWorkspaceText(params: Record<string, unknown>) {
        calls.push(params);
        return modelResult({ c1: "$120", c2: "annual" });
      },
      async cancelWorkspaceText(params: Record<string, unknown>) {
        cancelled = params;
      },
    } as unknown as CreateDocumentComparisonServiceOptions["agent"];
    const service = createDocumentComparisonService({
      agent,
      dataRoot: () => join(workspacePath, ".orvlet"),
      logger,
      now: () => 1_800_000_000_000,
    });
    const workspace = { workspacePath, workspaceIdentity: "local:comparison-project" };
    const result = await service.extractRow({
      ...workspace,
      filePath: "quote.txt",
      columns: ["Price", "Billing"],
      selection,
      operationId: "row-operation-1",
    });
    assert.deepEqual(result, {
      filePath: "quote.txt",
      values: ["$120", "annual"],
      truncated: false,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.querySource, "document_comparison");
    assert.deepEqual(calls[0]?.selection, selection);
    assert.match(String(calls[0]?.prompt), /The annual price is \$120\./u);
    const tools = calls[0]?.tools as Array<{ name: string; inputSchema: { required: string[] } }>;
    assert.equal(tools[0]?.name, "record_row");
    assert.deepEqual(tools[0]?.inputSchema.required, ["c1", "c2"]);

    await service.cancel({ ...workspace, operationId: "row-operation-1" });
    assert.deepEqual(cancelled, { ...workspace, operationId: "row-operation-1" });
  });
});

test("Host suggests columns from at most three bounded excerpts and saves private Markdown only on request", async () => {
  await withDirectory(async (workspacePath) => {
    await Promise.all(
      ["one.txt", "two.txt", "three.txt", "four.txt"].map((name) =>
        writeFile(join(workspacePath, name), `${name}: content`, "utf8"),
      ),
    );
    const prompts: string[] = [];
    const agent = {
      async generateWorkspaceText(params: { prompt?: string }) {
        prompts.push(params.prompt ?? "");
        return { text: '["Price", "Term"]', selection };
      },
      async cancelWorkspaceText() {},
    } as unknown as CreateDocumentComparisonServiceOptions["agent"];
    const dataRoot = join(workspacePath, ".orvlet");
    const service = createDocumentComparisonService({
      agent,
      dataRoot: () => dataRoot,
      logger,
      now: () => 42,
    });
    const workspace = { workspacePath, workspaceIdentity: "local:comparison-project" };
    const suggestions = await service.suggestColumns({
      ...workspace,
      files: ["one.txt", "two.txt", "three.txt", "four.txt"],
      selection,
    });
    assert.deepEqual(suggestions, ["Price", "Term"]);
    assert.equal((prompts[0]?.match(/^## /gmu) ?? []).length, 3);
    assert.match(prompts[0] ?? "", /one\.txt: content/u);
    assert.doesNotMatch(prompts[0] ?? "", /four\.txt/u);

    const rows: DocumentComparisonRow[] = [
      { filePath: "one.txt", status: "done", values: ["$5", "monthly"] },
      {
        filePath: "two.txt",
        status: "error",
        values: ["", ""],
        error: "The model did not return a row.",
      },
    ];
    const saved = await service.saveTable({
      ...workspace,
      taskId: "task-123",
      columns: ["Price", "Term"],
      rows,
    });
    const savedRealPath = await realpath(saved.path);
    assert.ok(savedRealPath.startsWith(`${await realpath(dataRoot)}/comparisons/`));
    assert.match(await readFile(saved.path, "utf8"), /\| File \| Price \| Term \| Status \|/u);
    assert.match(await readFile(saved.path, "utf8"), /The model did not return a row/u);
    assert.deepEqual(readDocumentComparisonSources(await readFile(saved.path, "utf8")), { schemaVersion: 1, ...workspace, filePaths: ["one.txt"] });
    assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
    assert.equal(
      (await stat(join(dataRoot, "comparisons", savedRealPath.split("/").at(-2)!))).mode & 0o777,
      0o700,
    );
    assert.notEqual(saved.path, join(workspacePath, "one.txt"));
  });
});

test("PDF and image OCR go through the Host helper and text is capped with a row notice", async () => {
  await withDirectory(async (workspacePath) => {
    await writeFile(join(workspacePath, "scan.pdf"), "pdf bytes");
    await writeFile(join(workspacePath, "scan.heic"), "image bytes");
    const seen: string[] = [];
    const extractor = Object.assign(
      async (path: string) => {
        seen.push(path);
        return { pageCount: 1, pages: [{ page: 1, text: "PDF OCR text", method: "ocr" as const }] };
      },
      {
        async ocrImage(path: string) {
          seen.push(path);
          return {
            pageCount: 1,
            pages: [{ page: 1, text: "Image OCR text", method: "ocr" as const }],
          };
        },
      },
    ) as KnowledgePdfExtractor;
    const pdf = await readDocumentComparisonFile({
      workspacePath,
      filePath: "scan.pdf",
      pdfExtractor: extractor,
    });
    const image = await readDocumentComparisonFile({
      workspacePath,
      filePath: "scan.heic",
      pdfExtractor: extractor,
    });
    assert.equal(pdf.text, "PDF OCR text");
    assert.equal(image.text, "Image OCR text");
    assert.equal(seen.length, 2);

    const longPath = join(workspacePath, "long.txt");
    const file = await open(longPath, "w");
    try {
      await file.truncate(60_001);
      await file.write(Buffer.alloc(60_001, 120), 0, 60_001, 0);
    } finally {
      await file.close();
    }
    const long = await readDocumentComparisonFile({ workspacePath, filePath: "long.txt" });
    assert.equal(long.text.length, 60_000);
    assert.equal(long.truncated, true);
  });
});


test("saved comparison provenance roundtrips original owner but excludes failed and unsafe sources", () => {
  const markdown = renderDocumentComparisonArtifactMarkdown(["Cost"], [
    { filePath: "folder/source.txt", status: "done", values: ["7"] },
    { filePath: "../outside.txt", status: "done", values: ["8"] },
    { filePath: "failed.txt", status: "error", values: [""], error: "Refused" },
  ], { workspacePath: "/same", workspaceIdentity: " remote:A ", remoteSessionId: " A " });
  assert.deepEqual(readDocumentComparisonSources(markdown), { schemaVersion: 1, workspacePath: "/same", workspaceIdentity: "remote:A", filePaths: ["folder/source.txt"] });
  assert.ok(!markdown.includes('remoteSessionId'));
  assert.equal(readDocumentComparisonSources('<!-- orvlet-comparison-sources {bad} -->\n'), null);
  assert.equal(readDocumentComparisonSources(renderDocumentComparisonMarkdown(["Cost"], [])), null);
});


test("live and persisted source path guard refuses route shortcuts", () => {
  for (const path of ["folder//source.txt", "folder/", "./source.txt", "source\0.txt", "C:source.txt", "%2e%2e/source.txt", "/source.txt", "folder\\source.txt"]) {
    assert.equal(isSafeDocumentComparisonSourcePath(path), false, path);
    const saved = renderDocumentComparisonArtifactMarkdown(["Cost"], [{ filePath: path, status: "done", values: ["7"] }], { workspacePath: "/owned" });
    assert.deepEqual(readDocumentComparisonSources(saved)?.filePaths, []);
  }
});
