// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/dynamic-workflow/test/guide-skill-templates.test.ts
// specs/multi-agent-commands.md: the /teamwork and /research skills ship script templates the model
// adapts; each `<!-- compile -->` block must typecheck and pass the analyzer, so a model that copies
// it starts from a script the compiler accepts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeWorkflowScript } from "../src/analysis/analyze.ts";

const skillsRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "orvlet-guide-plugin", "skills");

async function compileBlocks(relativePath: string): Promise<string[]> {
  const text = await readFile(join(skillsRoot, relativePath), "utf8");
  return [...text.matchAll(/<!-- compile -->\n```ts\n([\s\S]*?)\n```/gu)].map((match) => match[1]!);
}

for (const skill of ["teamwork/SKILL.md", "deep-research/SKILL.md"]) {
  test(`${skill}: the template compiles and passes the analyzer`, async () => {
    const blocks = await compileBlocks(skill);
    assert.equal(blocks.length, 1, "one template block");
    const result = analyzeWorkflowScript(blocks[0]!);
    assert.deepEqual(
      result.diagnostics.map((diagnostic) => `${diagnostic.message}`),
      [],
      "no diagnostics",
    );
    assert.equal(result.ok, true);
  });
}

// specs/multi-agent-commands.md, "Tools and network approvals": the /research actors read
// untrusted pages, so each gets only the tools its job needs and none gets Bash, Edit or Write.
test("deep-research/SKILL.md: every actor has a tool list and none can run commands or edit", async () => {
  const [template] = await compileBlocks("deep-research/SKILL.md");
  const actors = [...template!.matchAll(/agent\(\s*("[^"]+"|`[^`]+`)\s*,\s*\{([\s\S]*?)\}\)(?:\.ask|;)/gu)].map((match) => ({
    name: match[1]!.replace(/[`"]/gu, ""),
    tools: /tools:\s*\[([^\]]*)\]/u.exec(match[2]!)?.[1]?.split(",").map((tool) => tool.trim().replace(/"/gu, "")).filter(Boolean),
  }));
  assert.equal((template!.match(/\bagent\(/gu) ?? []).length, actors.length, "every agent() call has a persona object");
  assert.deepEqual(
    Object.fromEntries(actors.map((actor) => [actor.name, actor.tools])),
    {
      planner: [],
      "researcher-${index + 1}": ["WebSearch", "WebFetch"],
      checker: ["WebFetch"],
      "cross-checker-${n + 1}": ["WebSearch", "WebFetch"],
      writer: [],
    },
  );
  assert.doesNotMatch(template!, /"(Bash|Edit|Write|MultiEdit|NotebookEdit)"/u);
});

test("teamwork/SKILL.md: the explorer, orchestrator and critic only read and the report writer has no tools", async () => {
  const [template] = await compileBlocks("teamwork/SKILL.md");
  for (const role of ["explorer", "orchestrator", "critic"]) {
    assert.match(template!, new RegExp(`agent\\("${role}", \\{[\\s\\S]*?tools: \\["Read", "Grep", "Glob"\\],\\s*\\}\\)`, "u"), role);
  }
  assert.match(template!, /agent\("reporter", \{[^}]*tools: \[\] \}\)/u);
  assert.match(template!, /agent\(`worker-\$\{task\.id\}`/u);
});
