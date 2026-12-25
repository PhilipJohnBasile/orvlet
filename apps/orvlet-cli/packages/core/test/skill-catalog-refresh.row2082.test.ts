// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/skill-catalog-refresh.row2082.test.ts
// specs/skill-catalog-idle-refresh.md (row 2082): the catalog is replaced only when it differs, a failed
// read keeps the previous catalog, and subagents keep the catalog they started with.
import assert from "node:assert/strict";
import test from "node:test";
import { refreshSkillCatalogAtIdle, skillCatalogSignature } from "../src/runtime/methods/skill-catalog-refresh.ts";

const skill = (name: string, description = name) => ({ name, description, path: `/skills/${name}/SKILL.md`, safeToAutoLoad: true }) as never;
const outcome = (...skills: unknown[]) => ({ skills, diagnostics: [], totalDiscovered: skills.length }) as never;

function runtime(options: { current: unknown; next: () => Promise<unknown>; config?: Record<string, unknown> }) {
  const logs: string[] = [];
  const fake = {
    skillLoadOutcome: options.current,
    workspaceRoot: "/repo",
    config: options.config ?? {},
    logger: { info: (message: string) => logs.push(message), warn: (message: string) => logs.push(message) },
    skillPort: { discoverSkills: options.next },
  };
  return { fake: fake as never, state: fake, logs };
}

test("the signature ignores order and changes with a description or a policy", () => {
  assert.equal(skillCatalogSignature(outcome(skill("a"), skill("b"))), skillCatalogSignature(outcome(skill("b"), skill("a"))));
  assert.notEqual(skillCatalogSignature(outcome(skill("a"))), skillCatalogSignature(outcome(skill("a", "changed"))));
  assert.notEqual(skillCatalogSignature(outcome(skill("a"))), skillCatalogSignature(outcome()));
  assert.equal(skillCatalogSignature(undefined), "");
});

test("an unchanged catalog keeps the same object; a changed one is replaced and reports added and removed names", async () => {
  const current = outcome(skill("alpha"), skill("old"));
  const same = runtime({ current, next: async () => outcome(skill("old"), skill("alpha")) });
  assert.deepEqual(await refreshSkillCatalogAtIdle(same.fake, {} as never), { changed: false, added: [], removed: [] });
  assert.equal(same.state.skillLoadOutcome, current, "no replacement without a change (the prompt cache stays)");

  const changed = runtime({ current, next: async () => outcome(skill("alpha"), skill("new")) });
  assert.deepEqual(await refreshSkillCatalogAtIdle(changed.fake, {} as never), { changed: true, added: ["new"], removed: ["old"] });
  assert.deepEqual((changed.state.skillLoadOutcome as { skills: Array<{ name: string }> }).skills.map((entry) => entry.name), ["alpha", "new"]);
  assert.ok(changed.logs.includes("Skill catalog refreshed at the task's idle point"));
});

test("a failed read keeps the previous catalog and logs; subagents and workflow actors are not refreshed", async () => {
  const current = outcome(skill("alpha"));
  const failing = runtime({
    current,
    next: async () => {
      throw new Error("unreadable");
    },
  });
  assert.equal((await refreshSkillCatalogAtIdle(failing.fake, {} as never)).changed, false);
  assert.equal(failing.state.skillLoadOutcome, current);
  assert.deepEqual(failing.logs, ["Skill catalog refresh failed; the previous catalog stays"]);

  let reads = 0;
  const child = runtime({ current, next: async () => (reads++, outcome()), config: { subagentContext: { agentPrompt: "x" } } });
  assert.equal((await refreshSkillCatalogAtIdle(child.fake, {} as never)).changed, false);
  const actor = runtime({ current, next: async () => (reads++, outcome()), config: { workflowActor: { id: "a" } } });
  assert.equal((await refreshSkillCatalogAtIdle(actor.fake, {} as never)).changed, false);
  assert.equal(reads, 0, "their catalogs are not read again");
});
