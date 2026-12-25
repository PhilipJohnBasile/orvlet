// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workflow-webfetch-receipts.test.ts
// `web.fetchReceipts()` in dynamic workflows (specs/dynamic-workflows.md, "WebFetch receipts"): a
// registered, journaled world-read op of the production facade (not the snippet facade). The WebFetch
// handler records what each call actually returned, per session, in memory; the driver answers the op
// with the receipts of this run's actor sessions only.
import assert from "node:assert/strict";
import test from "node:test";
import { FACADE_DTS, SNIPPET_FACADE_DTS } from "@orvlet/dynamic-workflow";
import { WORLD_READ_REGISTRY } from "../../dynamic-workflow/src/facade/registry.ts";
import {
  clearWebFetchReceiptsForTests,
  recordWebFetchReceipt,
  webFetchReceiptsForSessions,
  WEBFETCH_RECEIPT_MAX_PER_SESSION,
  WEBFETCH_RECEIPT_MAX_TEXT_CHARS,
} from "../../core/src/tool/handlers/webfetch-receipts.ts";
import { executeWorldRead } from "../src/app/workflow-world-read.js";

const baseDeps = { cwd: "/work", executionPort: {} as never, fileSystemPort: {} as never };

test("web.fetchReceipts is registered and declared only in the production facade", () => {
  assert.ok(WORLD_READ_REGISTRY.some((row) => row.container === "web" && row.member === "fetchReceipts" && row.op === "web-fetch-receipts"));
  assert.match(FACADE_DTS, /declare const web: \{\n {2}fetchReceipts\(\): Promise<WebFetchReceipt\[\]>;/u);
  assert.doesNotMatch(SNIPPET_FACADE_DTS, /declare const web/u);
});

test("receipts keep the page text only for successful fetches, bounded, per session", () => {
  clearWebFetchReceiptsForTests();
  recordWebFetchReceipt("actor-a", { url: "https://a.example/", finalUrl: "https://a.example/", status: 200, ok: true, text: "Page A text." });
  recordWebFetchReceipt("actor-a", { url: "https://a.example/missing", finalUrl: "https://a.example/missing", status: 404, ok: false, text: "body" });
  recordWebFetchReceipt("actor-b", { url: "https://b.example/", finalUrl: "https://b.example/", status: 200, ok: true, text: "x".repeat(WEBFETCH_RECEIPT_MAX_TEXT_CHARS + 10) });
  recordWebFetchReceipt("other-run", { url: "https://c.example/", finalUrl: "https://c.example/", status: 200, ok: true, text: "C" });
  const receipts = webFetchReceiptsForSessions(["actor-a", "actor-b"]);
  assert.deepEqual(receipts.map((receipt) => [receipt.sessionId, receipt.url, receipt.ok, receipt.text.length, receipt.truncated]), [
    ["actor-a", "https://a.example/", true, 12, false],
    ["actor-a", "https://a.example/missing", false, 0, false],
    ["actor-b", "https://b.example/", true, WEBFETCH_RECEIPT_MAX_TEXT_CHARS, true],
  ]);
  for (let index = 0; index < WEBFETCH_RECEIPT_MAX_PER_SESSION + 5; index++) {
    recordWebFetchReceipt("actor-c", { url: `https://d.example/${index}`, finalUrl: `https://d.example/${index}`, status: 200, ok: true, text: "d" });
  }
  const many = webFetchReceiptsForSessions(["actor-c"]);
  assert.equal(many.length, WEBFETCH_RECEIPT_MAX_PER_SESSION);
  assert.equal(many[0]?.url, "https://d.example/5", "oldest receipts go first");
  clearWebFetchReceiptsForTests();
});

test("the world read returns the driver's receipts and refuses arguments or a missing port", async () => {
  const receipt = { actor: "researcher-1", url: "https://a.example/", finalUrl: "https://a.example/", status: 200, ok: true, text: "A", truncated: false };
  assert.deepEqual(await executeWorldRead({ ...baseDeps, webFetchReceipts: () => [receipt] }, "web-fetch-receipts", []), [receipt]);
  await assert.rejects(executeWorldRead(baseDeps, "web-fetch-receipts", []), /web\.fetchReceipts is not available here/u);
  await assert.rejects(
    executeWorldRead({ ...baseDeps, webFetchReceipts: () => [] }, "web-fetch-receipts", ["x"]),
    /takes no arguments/u,
  );
});

test("a script using web.fetchReceipts compiles and lowers to a journaled read", async () => {
  const { compileWorkflowScript } = await import("../../dynamic-workflow/src/compiler/compile.ts");
  const { lowerWorkflowScript } = await import("../../dynamic-workflow/src/lowering/lower.ts");
  const script = [
    'phase("Read");',
    'const text = await agent("reader", { tools: ["WebFetch"] }).ask("Fetch https://a.example/ with WebFetch.");',
    "const receipts = await web.fetchReceipts();",
    "return { text, fetched: receipts.filter((receipt) => receipt.ok).map((receipt) => receipt.url) };",
  ].join("\n");
  const compiled = compileWorkflowScript(script);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  const lowered = lowerWorkflowScript(script) as unknown as { ok: boolean; lowered: { code: string } };
  assert.equal(lowered.ok, true);
  assert.match(lowered.lowered.code, /__host\.worldRead\("world-read#\d+", "web-fetch-receipts", \[\]\)/u);
});
