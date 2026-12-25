import assert from "node:assert/strict";
import test from "node:test";
import { inferWorkKind, proposeOnboardingSetup, type OnboardingFacts } from "../src/onboarding/onboardingInference.js";

const base: OnboardingFacts = { rootEntries: [], packageDependencies: [], pythonDependencies: [], hardware: null, otherAgents: null };
const researcher: OnboardingFacts = { ...base, rootEntries: ["pyproject.toml", "train.py", "analysis.ipynb", "data", "checkpoints"], pythonDependencies: ["torch>=2", "numpy", "mlx"], hardware: { machine: "Apple M5 Max", memoryGb: 128, recommendedModel: "Qwen3 8B", installedModels: [] } };
const webdev: OnboardingFacts = { ...base, rootEntries: ["package.json", "tsconfig.json", "vite.config.ts", "src"], packageDependencies: ["react", "vite", "typescript"], hardware: { machine: "Apple M2", memoryGb: 16, recommendedModel: "Qwen3 4B", installedModels: ["Llama 3.2 3B"] } };

test("two different profiles infer different defaults", () => {
  const a = proposeOnboardingSetup(researcher);
  const b = proposeOnboardingSetup(webdev);
  const value = (p: typeof a, id: string) => p.facts.find((f) => f.id === id)?.value;
  assert.equal(value(a, "workKind"), "Machine learning research");
  assert.equal(value(b, "workKind"), "Web development");
  for (const id of ["assistantName", "persona", "tools", "workspace", "model"]) assert.notEqual(value(a, id), value(b, id), id);
  assert.equal(value(b, "model"), "Llama 3.2 3B");
});

test("every inferred fact names its source and evidence", () => {
  for (const f of proposeOnboardingSetup(researcher).facts) assert.ok(f.source && f.evidence, f.id);
});

test("a declined source is absent and unknowns become questions", () => {
  const declined = proposeOnboardingSetup({ ...base, rootEntries: null });
  assert.equal(declined.facts.some((f) => f.source === "project"), false);
  assert.deepEqual(declined.questions.map((q) => q.id).sort(), ["model", "workKind"]);
  const answered = proposeOnboardingSetup({ ...base, rootEntries: null }, { workKind: "web-development", model: "a cloud model" });
  assert.equal(answered.questions.length, 0);
  assert.equal(answered.facts.find((f) => f.id === "workKind")?.source, "answer");
});

test("no signals asks instead of guessing", () => {
  assert.equal(inferWorkKind({ ...base, rootEntries: ["README.md"] }).kind, "unknown");
});
