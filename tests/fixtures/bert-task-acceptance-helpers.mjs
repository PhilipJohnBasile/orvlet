// Actual UI input and independent numerical comparison; no mocked model output.
import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { waitFor } from "./desktop-acceptance-helpers.mjs";

export async function verifyFrozenBertIdentity(reference) {
  assert.ok(Array.isArray(reference.cases) && reference.cases.length > 0, "Original task references must contain cases");
  const maskedLanguage = reference.cases.every((item) => ["fill-mask", "next-sentence"].includes(item.task));
  if (maskedLanguage) {
    const ranks = new Map([
      [6, ["google-bert/bert-base-uncased", "86b5e0934494bd15c9632b12f734a8a67f723594"]],
      [113, ["google-bert/bert-base-cased", "cd5ef92a9fb2f889e972770a36d4ed042daf221e"]],
      [878, ["google-bert/bert-base-german-cased", "0b061b4f7ce140d10dce6b6bd8a77da8ec80931b"]],
      [255, ["google-bert/bert-base-chinese", "8f23c25b06e129b6c986331a13d8d025a92cf0ea"]],
    ]);
    const legacy = reference.rank === undefined && reference.repository === ranks.get(6)[0] && reference.revision === ranks.get(6)[1];
    assert.deepEqual(ranks.get(legacy ? 6 : reference.rank), [reference.repository, reference.revision]);
    assert.equal(reference.tolerance, 0.001);
    assert.equal(reference.probabilityTolerance, 0.00001);
    assert.ok(reference.artifactHashes && ["model.safetensors", "config.json", "tokenizer.json", "tokenizer_config.json"]
      .every((name) => /^[0-9a-f]{64}$/.test(reference.artifactHashes[name])), "Complete original artifact hashes are required");
    for (const [name, hash] of Object.entries(reference.artifactHashes)) {
      assert.ok(name && ![".", ".."].includes(name) && !/[\\/]/.test(name) && /^[0-9a-f]{64}$/.test(hash), "Original artifact names and hashes must be valid");
    }
    assert.equal(reference.reference.device, "cpu");
    assert.equal(reference.reference.dtype, "float32");
    if (!legacy) {
      assert.equal(reference.reference.publicClass, "BertForPreTraining");
      assert.equal(reference.reference.attention, "eager");
      assert.equal(reference.reference.maximumTokens, 512);
      assert.equal(reference.reference.vocabulary, new Map([[6, 30522], [113, 28996], [878, 30000], [255, 21128]]).get(reference.rank));
      assert.equal(reference.tensorReview.completeOriginalMLMPoolerNSP, true);
      assert.equal(reference.tensorReview.allOriginalTensorsEqual, true);
      assert.deepEqual(reference.cases.map((item) => item.name).sort(), ["single-mask", "multiple-masks", "unicode-accents", "original-casing", "sentence-pair-0", "sentence-pair-1", "eight-masks-full-window", "complete-window"].sort());
      assert.equal(reference.cancellationCase.input_ids.length, 512);
      assert.equal(reference.cancellationCase.input_ids.filter((id) => id === reference.reference.maskTokenId).length, 8);
      assert.equal(reference.cancellationCase.top_k, 50);
    }
  }
  const coverage = (await readFile("docs/model-coverage/hf2000-2026-10-06/coverage.jsonl", "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((row) => row.repository === reference.repository);
  assert.ok(coverage, "The checkpoint must belong to the frozen inventory");
  assert.equal(coverage.repository, reference.repository);
  assert.equal(coverage.revision, reference.revision);
  if (reference.rank !== undefined) assert.equal(coverage.rank, reference.rank);
}

export async function fillTextTaskInput(page, example) {
  const label =
    example.task === "fill-mask"
      ? "Predict missing words"
      : example.task === "classify"
        ? "Classify text"
        : example.task === "detect-replaced"
          ? "Detect replaced tokens"
          : "Sentence relationship";
  const task = page.getByRole("combobox", { name: "Task", exact: true });
  if (!(await task.textContent()).includes(label)) {
    await task.click();
    await page.getByRole("option", { name: label, exact: true }).click();
  }
  await page
    .getByLabel(
      example.task === "fill-mask"
        ? "Text with missing words"
        : example.task === "classify"
          ? "Text to classify"
          : example.task === "detect-replaced"
            ? "Text to inspect"
            : "First sentence",
      {
        exact: true,
      },
    )
    .fill(example.text);
  if (example.task === "fill-mask")
    await page.getByLabel("Suggestions per mask", { exact: true }).fill(String(example.top_k));
  else if (example.task === "next-sentence")
    await page.getByLabel("Second sentence", { exact: true }).fill(example.text_pair);
  else if (example.task === "classify")
    await page.getByLabel("Second text (optional)", { exact: true }).fill(example.text_pair ?? "");
}
export async function evaluateTextTask(page, example, label, reference) {
  await fillTextTaskInput(page, example);
  const started = performance.now();
  await page.getByRole("button", { name: "Run prediction", exact: true }).click();
  await page.getByTestId("text-analysis-results").waitFor({ timeout: 90_000 });
  const actual = await page.getByTestId("text-analysis-results").evaluate((section) => ({
    text: section.textContent,
    words: [...section.querySelectorAll("li[data-token-id]:not([data-token-position])")].map(
      (row) => ({
        token_id: Number(row.dataset.tokenId),
        logit: Number(row.dataset.logit),
        probability: Number(row.dataset.probability),
        text: row.querySelector(".whitespace-pre-wrap").textContent,
      }),
    ),
    relationships: [...section.querySelectorAll("li[data-label-index]")].map((row) => ({
      index: Number(row.dataset.labelIndex),
      label: row.querySelector("span").textContent,
      logit: Number(row.dataset.logit),
      probability: Number(row.dataset.probability),
    })),
    tokens: [...section.querySelectorAll("li[data-token-position]")].map((row) => ({
      position: Number(row.dataset.tokenPosition),
      token_id: Number(row.dataset.tokenId),
      token: row.querySelector(".font-mono").textContent,
      special: row.textContent.includes(" · special token"),
      logit: Number(row.dataset.logit),
      probability: Number(row.dataset.probability),
    })),
  }));
  const expected =
    example.task === "fill-mask"
      ? example.predictions.flatMap((mask) => mask.candidates)
      : example.predictions;
  const rows =
    example.task === "fill-mask"
      ? actual.words
      : example.task === "detect-replaced"
        ? actual.tokens
        : actual.relationships;
  assert.equal(rows.length, expected.length);
  let maximumLogitError = 0,
    maximumProbabilityError = 0;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index],
      target = expected[index];
    assert.equal(
      ["fill-mask", "detect-replaced"].includes(example.task) ? row.token_id : row.index,
      ["fill-mask", "detect-replaced"].includes(example.task) ? target.token_id : target.index,
    );
    maximumLogitError = Math.max(maximumLogitError, Math.abs(row.logit - target.logit));
    maximumProbabilityError = Math.max(
      maximumProbabilityError,
      Math.abs(row.probability - target.probability),
    );
    if (example.task === "fill-mask") assert.equal(row.text, target.text);
    if (example.task === "classify") assert.equal(row.label, target.label);
    if (example.task === "next-sentence") assert.equal(row.label,
      target.label === "IsNext" ? "Second sentence follows" : "Second sentence does not follow");
    if (example.task === "detect-replaced") {
      assert.equal(row.position, target.position);
      assert.equal(row.token, target.token);
      assert.equal(row.special, target.special);
    }
  }
  assert.ok(maximumLogitError <= reference.tolerance, `${label}: fixed logit tolerance`);
  assert.ok(
    maximumProbabilityError <= reference.probabilityTolerance,
    `${label}: fixed probability tolerance`,
  );
  assert.ok(actual.text.includes(`${example.input_ids.length} input tokens`));
  if (example.task === "detect-replaced")
    assert.ok(actual.text.includes("Each token is scored independently"));
  if (example.task === "classify") {
    assert.ok(
      actual.text.includes(
        example.classification_mode === "multi-label"
          ? "Each label is scored independently"
          : "The label probabilities sum to 100%",
      ),
    );
  }
  await waitFor(
    () => page.getByRole("button", { name: "Run prediction", exact: true }).isEnabled(),
    "prediction controls become usable again",
  );
  return {
    label,
    task: example.task,
    actual,
    maximumLogitError,
    maximumProbabilityError,
    inputTokens: example.input_ids.length,
    endToEndMs: performance.now() - started,
  };
}

export async function collectTextTaskTraces(directory, output, hash) {
  const traces = [];
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child);
      else
        traces.push({
          path: child.slice(output.length + 1),
          bytes: (await stat(child)).size,
          sha256: await hash(child),
        });
    }
  }
  await visit(directory);
  return traces;
}
