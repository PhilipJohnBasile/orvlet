// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";

const legacy = {
  rank: 2,
  repository: "cross-encoder/ms-marco-MiniLM-L6-v2",
  revision: "233902d25c440f23af6f7d6e94d2946bac0bee0a",
};
const requiredArtifacts = ["config.json", "model.safetensors", "tokenizer.json", "tokenizer_config.json"];
const optionalArtifacts = ["special_tokens_map.json", "added_tokens.json", "vocab.txt"];

export function validateRerankArtifactNames(hashes, localNames = requiredArtifacts) {
  for (const name of [...requiredArtifacts, ...optionalArtifacts.filter((item) => localNames.includes(item))])
    assert.ok(Object.hasOwn(hashes, name), `Bind every consumed checkpoint artifact: ${name}`);
}

export function frozenRerankReference(reference, coverage) {
  const row = coverage.find((item) => item.repository === reference.repository);
  assert.ok(row, "Reference repository is outside the frozen target");
  assert.equal(reference.revision, row.revision, "Frozen checkpoint revision changed");
  const historical = reference.repository === legacy.repository && reference.revision === legacy.revision;
  assert.equal(reference.rank ?? (historical ? legacy.rank : undefined), row.rank, "Frozen rank changed");
  const activation = reference.activation ?? (historical ? "identity" : undefined);
  assert.ok(["identity", "sigmoid"].includes(activation), "Declare the original score activation");
  const scoring = activation === "identity" ? "bert-cross-encoder-logit" : "bert-cross-encoder-sigmoid";
  if (reference.scoring !== undefined) assert.equal(reference.scoring, scoring);
  assert.equal(reference.tolerance, 0.001, "Preserve the original fixed score tolerance");
  const artifactHashes = reference.artifactHashes ?? (historical ? row.artifactHashes : undefined);
  assert.ok(artifactHashes && Object.keys(artifactHashes).length > 0, "Reference artifact hashes are required");
  validateRerankArtifactNames(artifactHashes);
  for (const [name, digest] of Object.entries(artifactHashes)) {
    assert.ok(name && !name.includes("/") && !name.includes("\\") && name !== "..", "Use root checkpoint files only");
    assert.match(digest, /^[a-f0-9]{64}$/, "Invalid checkpoint digest");
    if (row.artifactHashes?.[name]) assert.equal(digest, row.artifactHashes[name], "Previously reviewed artifact changed");
  }
  const cases = reference.cases.filter((item) => (item.expectedNativeStatus ?? 200) === 200 && item.appCase !== false);
  assert.ok(cases.length > 0, "No applicable positive app cases");
  for (const item of cases) originalRerankScores(item, activation);
  return { row, activation, scoring, artifactHashes, cases, omittedCases: reference.cases.length - cases.length };
}

export function originalRerankScores(example, activation) {
  assert.ok(["identity", "sigmoid"].includes(activation));
  assert.equal(example.logits.length, example.documents.length);
  const scores = example.logits.map((logit) => {
    assert.ok(Number.isFinite(logit), "Original logit must be finite");
    if (activation === "identity") return logit;
    if (logit >= 0) return 1 / (1 + Math.exp(-logit));
    const numerator = Math.exp(logit);
    return numerator / (1 + numerator);
  });
  if (example.scores !== undefined) {
    assert.equal(example.scores.length, scores.length);
    scores.forEach((score, index) => assert.ok(Math.abs(score - example.scores[index]) <= 1e-12, "Original declared activation and scores disagree"));
  }
  return scores;
}
