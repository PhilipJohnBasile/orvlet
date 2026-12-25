import assert from "node:assert/strict";
import test from "node:test";
import { observeResearch, projectResearchEvidence, RESEARCH_PREVIEW_CHARS, researchPageText, validateResearch } from "../src/project-interview/research.js";

test("summary contradictions cannot become page evidence", () => {
  const input = { url: "https://example.com" };
  const output = { status: 200, finalUrl: input.url, result: "Example has no bilingual support." };
  const receipt = { url: input.url, finalUrl: input.url, status: 200, ok: true, text: "Example supports English and Polish." };
  assert.deepEqual(observeResearch("WebFetch", output), [], "a model summary alone is not evidence");
  const text = researchPageText(input, output, [receipt]);
  const sources = observeResearch("WebFetch", output, text);
  const section = (quote: string, url = "https://example.com") => `Research status: Retrieved sources.\n- Name: Example\n  Source: ${url}\n  Evidence: ${quote}\nFeature gaps: Not assessed.`;
  assert.throws(() => validateResearch(section(output.result), sources, false), /source evidence.*copied verbatim/u);
  assert.throws(() => validateResearch(section(receipt.text, "https://unfetched.example"), sources, false), /not in retrieved final URLs \(https:\/\/example\.com\)/u);
  validateResearch(section(receipt.text), sources, false);
  const longText = `${"Header padding. ".repeat(300)}Tail Fact: Example ships native SLA dashboards for teams.`;
  const longSources = observeResearch("WebFetch", output, longText);
  assert.equal(projectResearchEvidence(longSources)[0]?.text.length, RESEARCH_PREVIEW_CHARS);
  validateResearch(section("Tail Fact: Example ships native SLA dashboards for teams."), longSources, false);
  for (const changed of [{ ...output, status: 503 }, { ...output, finalUrl: "https://other.example" }])
    assert.equal(researchPageText(input, changed, [receipt]), undefined);
});
