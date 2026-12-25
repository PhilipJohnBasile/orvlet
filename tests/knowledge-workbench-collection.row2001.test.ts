// Run with: pnpm exec tsx --test tests/knowledge-workbench-collection.row2001.test.ts
// specs/knowledge-preprocessing-workbench.md "Collection wiring": the workbench reads a collection's own indexed files.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { compareCollectionRecipes } from "../packages/services/src/knowledge/knowledgeWorkbenchCollection.ts";
import { parseWorkbenchQuestions } from "../packages/ui/src/settings/knowledge/knowledgeWorkbenchQuestions.ts";
import { DOCS, QUESTIONS } from "./fixtures/knowledge-rag/corpus.ts";

test("compareCollectionRecipes scores four recipes on a collection's indexed files and refuses an unindexed one", async () => {
  const root = await mkdtemp(join(tmpdir(), "row2001-"));
  try {
    const files = [];
    for (const doc of DOCS) {
      const path = join(root, doc.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, doc.text);
      files.push({ path, size: doc.text.length, mtimeMs: 1, sha256: "0".repeat(64), kind: "text", chunks: [{}] });
    }
    const collection = { id: "kc_fixture01", name: "Handbook" } as never;
    const index = { files } as never;
    const questions = QUESTIONS.map((q) => ({
      question: q.question,
      relevant: q.relevant.map((r) => ({ ...r, path: join(root, r.path) })),
    }));
    const report = await compareCollectionRecipes({ collectionId: "kc_fixture01", questions }, collection, index);
    assert.equal(report.recipes.length, 4);
    assert.equal(report.documents, DOCS.length);
    assert.equal(new Set(report.recipes.map((r) => `${r.recallAtK}/${r.mrr}`)).size > 1, true, "recipes score differently");
    assert.match(report.markdown, /production-stripped/u);
    await assert.rejects(() => compareCollectionRecipes({ collectionId: "kc_fixture01", questions }, collection, undefined), /not indexed/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("question lines parse as `question => file | marker`", () => {
  assert.deepEqual(parseWorkbenchQuestions("Where is the key? => signing.md | lighthouse\nbad line\nB? => a.md"), [
    { question: "Where is the key?", relevant: [{ path: "signing.md", marker: "lighthouse" }] },
    { question: "B?", relevant: [{ path: "a.md" }] },
  ]);
});
