// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/learned-facts-chat-proposal.row1639.test.ts
// Row 1639 (specs/learned-facts-row-1639.md, "Learning from a document, a selected page or a chat"):
// a model's orvlet-learn-facts block parses strictly; the card shows each fact's exact text with Learn
// this fact and Dismiss, and outside the desktop app says learning runs only there; the official skill
// documents the same block and is seeded.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  describeLearnedFactRejection,
  LEARNED_FACTS_PROPOSAL_LANGUAGE,
  parseLearnedFactsProposal,
} from "../packages/shared/src/train-and-export/learnedFactsRow1639.ts";
import { LearnFactsProposalCard } from "../packages/ui/src/v4/LearnFactsProposalCard.tsx";
import { OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS } from "../apps/orvlet-cli/packages/bootstrap/src/app/official-plugin-definitions.ts";

const fact = {
  statement: "Your project's code name is Larkspur.",
  question: "What is my project's code name?",
  answer: "Larkspur",
  checkQuestions: ["What do we call the project internally?", "Tell me the project's code name.", "The project goes by which code name?"],
};

test("a proposal parses strictly and anything else is not a proposal", () => {
  assert.deepEqual(parseLearnedFactsProposal(JSON.stringify({ source: "notes.md", facts: [fact] })), { source: "notes.md", facts: [fact] });
  assert.equal(parseLearnedFactsProposal("{not json"), null);
  assert.equal(parseLearnedFactsProposal(JSON.stringify({ facts: [] })), null, "at least one fact");
  assert.equal(parseLearnedFactsProposal(JSON.stringify({ facts: Array.from({ length: 9 }, () => fact) })), null, "at most eight");
  assert.equal(parseLearnedFactsProposal(JSON.stringify({ facts: [{ ...fact, checkQuestions: ["a", "b"] }] })), null, "exactly three checks");
  assert.equal(parseLearnedFactsProposal(JSON.stringify({ facts: [fact], extra: 1 })), null, "no unknown fields");
  assert.equal(LEARNED_FACTS_PROPOSAL_LANGUAGE, "orvlet-learn-facts");
});

test("the card lists each proposed fact's exact text and says where learning runs", () => {
  const proposal = parseLearnedFactsProposal(JSON.stringify({ source: "onboarding-notes.md", facts: [fact] }))!;
  const html = renderToStaticMarkup(createElement(LearnFactsProposalCard, { proposal }));
  assert.match(html, /data-testid="learn-facts-proposal"/u);
  assert.match(html, /Learn facts from onboarding-notes\.md/u);
  assert.ok(html.includes("Your project&#x27;s code name is Larkspur.") || html.includes("Your project's code name is Larkspur."));
  for (const question of fact.checkQuestions) assert.ok(html.includes(question.replace(/'/gu, "&#x27;")) || html.includes(question));
  assert.match(html, /Nothing is learned until you choose Learn this fact/u);
  // Without the desktop platform there is nothing to approve with.
  assert.match(html, /data-testid="learn-facts-unavailable"/u);
  assert.doesNotMatch(html, /data-testid="learn-facts-learn"/u);
});

test("the new removal reasons have plain-English text", () => {
  assert.match(describeLearnedFactRejection(["removal-spill"], 0), /original answers to its check questions/u);
  assert.match(describeLearnedFactRejection(["removal-loses-recall"], 0), /another learned fact stop being recalled/u);
});

test("the learn-facts skill is bundled, seeded and documents the same block", async () => {
  assert.ok((OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS as readonly string[]).includes("skills/learn-facts/SKILL.md"));
  const skill = await readFile("apps/orvlet-cli/packages/orvlet-guide-plugin/skills/learn-facts/SKILL.md", "utf8");
  assert.match(skill, /name: learn-facts/u);
  const block = skill.match(/```orvlet-learn-facts\n([\s\S]*?)```/u)?.[1];
  assert.ok(block, "the skill shows an orvlet-learn-facts example");
  assert.ok(parseLearnedFactsProposal(block!), "the skill's example is a valid proposal");
  const seed = await readFile("apps/orvlet-cli/packages/cli/scripts/sea-official-plugin-assets.mjs", "utf8");
  assert.match(seed, /skills\/learn-facts\/SKILL\.md/u);
});
