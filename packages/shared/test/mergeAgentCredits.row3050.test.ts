// Run with: pnpm exec tsx --test packages/shared/test/mergeAgentCredits.row3050.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { composeMergeCommitMessage, messageWithoutAgentCredits, stripAgentCredits } from "../src/merge-agent-credits.js";

test("removes recognized agent trailers and generated-by lines, keeps humans and everything else", () => {
  const input = [
    "Add login",
    "",
    "Wire the form to the session API.",
    "",
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
    "",
    "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>",
    "Co-authored-by: Ada Lovelace <ada@example.com>",
    "Co-authored-by: Orvlet <noreply@orvlet.invalid>",
    "Co-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>",
    "Co-authored-by: Claude Shannon <claude@example.com>",
  ].join("\n");
  const result = stripAgentCredits(input);
  assert.deepEqual(result.removed, [
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
    "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>",
    "Co-authored-by: Orvlet <noreply@orvlet.invalid>",
    "Co-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>",
  ]);
  assert.equal(
    result.message,
    ["Add login", "", "Wire the form to the session API.", "", "Co-authored-by: Ada Lovelace <ada@example.com>", "Co-authored-by: Claude Shannon <claude@example.com>"].join("\n"),
  );
});

test("a message without credits is unchanged", () => {
  const text = "Fix bug\n\nPlain body.\nCo-authored-by: Sam <sam@example.com>";
  assert.deepEqual(stripAgentCredits(text), { message: text, removed: [] });
});

test("squash composes the title with the PR number and a list of commits; merge uses the merge-commit title", () => {
  const commits = [
    { headline: "Add form", body: "Body A\n\nCo-authored-by: Claude <noreply@anthropic.com>" },
    { headline: "Fix typo", body: "" },
  ];
  const squash = composeMergeCommitMessage({ method: "squash", number: 7, title: "Add login", headRef: "feat/login", owner: "acme", commits });
  assert.equal(squash.subject, "Add login (#7)");
  assert.match(squash.body, /^\* Add form\n\nBody A/u);
  assert.match(squash.body, /\* Fix typo$/u);
  const cleaned = messageWithoutAgentCredits(squash);
  assert.deepEqual(cleaned.removed, ["Co-authored-by: Claude <noreply@anthropic.com>"]);
  assert.doesNotMatch(cleaned.message.body, /anthropic/u);
  const merge = composeMergeCommitMessage({ method: "merge", number: 7, title: "Add login", headRef: "feat/login", owner: "acme", commits });
  assert.equal(merge.subject, "Merge pull request #7 from acme/feat/login");
  assert.equal(merge.body, "Add login");
});
