// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Verifies newly wired Host RPC methods for backend-to-frontend parity:
// 1. IEvaluationService.runToolProtocolBenchmark (specs/tool-protocol-eval.md)
// 2. IKnowledgeService.verifyCitations (specs/hybrid-document-rag.md)
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEvaluationService } from "../src/evaluations/evaluationService.js";
import { createKnowledgeService } from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../src/knowledge/knowledgeStore.js";
import { normalizeSettingsPatch } from "../src/setting/normalizeSettingsPatch.js";
import { appSettingsPatchSchema } from "@orvlet/shared";

test("IEvaluationService.runToolProtocolBenchmark refuses non-local URLs and runs against local mock OpenAI endpoint", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-eval-rpc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = createEvaluationService({
    dbPath: join(dir, "evaluations.sqlite"),
  });
  t.after(() => service.disposeAll());

  assert.equal(typeof service.runToolProtocolBenchmark, "function");

  await assert.rejects(
    () =>
      service.runToolProtocolBenchmark!({
        endpoint: "https://api.example.com/v1",
        model: "qwen3-8b",
      }),
    /local|loopback|http:\/\/127\.0\.0\.1|localhost/iu,
    "non-local URLs must be refused offline",
  );

  // Ephemeral 127.0.0.1 mock OpenAI server returning deterministic tool calls.
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      void raw;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "lookup_record",
                      arguments: JSON.stringify({
                        table: "configs",
                        record_id: "cfg_gateway_01",
                        include_audit: true,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const scorecard = await service.runToolProtocolBenchmark!({
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    model: "test-local-model",
    timeoutMs: 5_000,
  });

  assert.equal(scorecard.model, "test-local-model");
  assert.equal(scorecard.totalTurns, 24);
  assert.equal(scorecard.turns.length, 24);
  assert.equal(scorecard.turns[0]?.passed, true);
});

test("IKnowledgeService.verifyCitations reports unindexed collections and verifies citations against indexed chunks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-knowledge-verify-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "docs");
  await mkdir(source);
  const pdfPath = join(source, "handbook.pdf");
  await writeFile(pdfPath, "%PDF-placeholder");

  const store = createKnowledgeStore(join(dir, "index"));
  const service = createKnowledgeService({
    store,
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => {
      throw new Error("Verification must remain offline");
    }) as typeof fetch,
    resolvePdfExtractor: async () => async () => ({
      pageCount: 2,
      pages: [
        {
          page: 1,
          text: "Local safety rule: all indexes remain strictly on disk.",
          method: "text" as const,
        },
        {
          page: 2,
          text: "Retention policy: never upload private documents.",
          method: "text" as const,
        },
      ],
    }),
  });
  t.after(() => service.disposeAll());

  const workspace = { workspacePath: source, workspaceIdentity: "workspace:verify-test" };
  const collection = await service.createCollection({
    name: "Handbook",
    description: "",
    scope: "workspace",
    workspace,
  });

  assert.equal(typeof service.verifyCitations, "function");

  const before = await service.verifyCitations!({
    collectionId: collection.id,
    text: 'handbook.pdf, page 1: "all indexes remain strictly on disk"',
  });
  assert.deepEqual(before, { indexed: false, results: [] });

  await service.addSources({ id: collection.id, paths: [source] });
  await service.whenIdle();

  const verified = await service.verifyCitations!({
    collectionId: collection.id,
    text: [
      'According to handbook.pdf, page 1: "all indexes remain strictly on disk".',
      'Also handbook.pdf, page 99: "fabricated quote not in handbook".',
    ].join("\n"),
  });

  assert.equal(verified.indexed, true);
  assert.ok(verified.results.length >= 2, "both page citation claims should be extracted and checked");
  assert.equal(verified.results[0]?.status, "verified");
  assert.notEqual(verified.results[1]?.status, "verified");
});

test("orvletEngineDefaultThinkingBudget null reset sentinel parses and normalizes to own-key undefined", () => {
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineDefaultThinkingBudget: null }).success, true);
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineDefaultThinkingBudget: 4096 }).success, true);
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineDefaultThinkingBudget: 0 }).success, false);
  const normalized = normalizeSettingsPatch({ orvletEngineDefaultThinkingBudget: null });
  assert.equal("orvletEngineDefaultThinkingBudget" in normalized, true);
  assert.equal(normalized.orvletEngineDefaultThinkingBudget, undefined);
});
