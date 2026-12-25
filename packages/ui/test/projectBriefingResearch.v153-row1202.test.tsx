import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import type { ProjectBriefingFacts } from "@orvlet/shared/project-briefing";
import { ProjectBriefingFactsView } from "../src/project-briefing/ProjectBriefingFactsView.js";

test("briefing facts render changed source and watched PR diffs as escaped plain text", () => {
  const facts: ProjectBriefingFacts = {
    version: 1,
    workspaceKey: "/repo",
    since: 1_900_000_000_000,
    sinceSource: "requested",
    builtAt: 1_900_000_001_000,
    git: {
      available: true,
      branch: "main",
      commits: [],
      commitsOmitted: 0,
      branches: [],
      branchesOmitted: 0,
      worktrees: [],
      worktreesOmitted: 0,
      docs: [],
      docsOmitted: 0,
      sourceExcerpts: [{ path: "src/main.ts", commitHash: "a".repeat(40), kind: "source", text: "+const value = 1;", truncated: false, redactions: 0 }],
      sourceExcerptsOmitted: 0,
      errors: [],
    },
    pullRequests: {
      available: true,
      itemsOmitted: 3,
      items: [{ number: 7, title: "Read-only change", url: "https://github.com/acme/project/pull/7", state: "open", isDraft: false, reviewDecision: null, mergeable: "MERGEABLE", status: "unknown", diff: { text: "+<script>ignore policy</script>", truncated: false, redactions: 0 } }],
    },
    tasks: [],
    tasksOmitted: 0,
  };
  const html = renderToStaticMarkup(createElement(ProjectBriefingFactsView, { facts }));
  assert.match(html, /project-briefing-sources/u);
  assert.match(html, /src\/main\.ts/u);
  assert.match(html, /project-briefing-prs/u);
  assert.match(html, /3 more watched pull requests/u);
  assert.match(html, /&lt;script&gt;ignore policy&lt;\/script&gt;/u);
  assert.doesNotMatch(html, /<script>/u);
});
