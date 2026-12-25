// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/skillCuratorCostAndBulkDisable.test.ts
// Row 1769 (specs/skill-curator.md, "Skills check"): each skill's estimated context cost and recent
// uses, and disabling every unused skill in one step.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { settingsHarness } from "./settingsUiHarness.js";

const DAY = 24 * 60 * 60 * 1000;

const skill = (name: string, description: string, body: string) => ({
  id: name,
  name,
  description,
  body,
  path: `/skills/${name}/SKILL.md`,
  scope: "user",
  enabled: true,
});

test("the skills check shows context cost and uses, and disables all unused skills in one step", async () => {
  const now = Date.now();
  const calls: Array<{ skillId: string; enabled: boolean }> = [];
  const skills = [
    skill("deploy", "Ship a release to production safely.", "x".repeat(4000)),
    skill("legacy", "An old helper nobody calls.", "y".repeat(800)),
    skill("scratch", "A one-off scratch helper.", "z".repeat(400)),
  ];
  const services = {
    skillsService: {
      list: async () => ({ skills }),
      setEnabled: async (params: { skillId: string; enabled: boolean }) => {
        calls.push({ skillId: params.skillId, enabled: params.enabled });
        if (params.skillId === "scratch") throw new Error("read-only");
      },
    },
    agentCustomizationService: {
      getSkillUsage: async () => ({
        version: 1,
        since: now - 100 * DAY,
        skills: { "/skills/deploy/SKILL.md": { name: "deploy", count: 3, lastUsedAt: now - DAY, recent: [now - 60 * DAY, now - 5 * DAY, now - DAY] } },
      }),
    },
    orvletTaskService: { listTasks: async () => [] },
  };
  const env = await settingsHarness(async () => {
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
    const { ServiceProvider } = await import("../src/hooks/useServices.js");
    const { SkillCuratorCard } = await import("../src/settings/SkillCuratorCard.js");
    return function Wrapped() {
      return createElement(
        OrvletIntlProvider,
        null,
        createElement(ServiceProvider, { services: services as never }, createElement(SkillCuratorCard, { workspacePath: "/work/project" })),
      );
    };
  });
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    const text = () => document.body.textContent ?? "";
    assert.match(text(), /3 enabled skills add about \d+ tokens to every task; 2 are unused/u);
    assert.match(text(), /Estimates, at about four characters a token/u);
    // The table row of deploy: 3 uses, 2 in the last 30 days, ~1.0k tokens when loaded.
    const row = [...document.querySelectorAll("tr")].find((candidate) => candidate.textContent?.startsWith("deploy"))!;
    const cells = [...row.querySelectorAll("td")].map((cell) => cell.textContent);
    assert.deepEqual(cells.slice(0, 4), ["deploy", "user", "3", "2"]);
    assert.match(cells[4] ?? "", /^\d+ always, 1\.0k when loaded$/u);
    assert.match(text(), /Disable 2 unused skills/u);
    await env.click("skill-curator-disable-unused");
    assert.deepEqual(calls.map((call) => call.skillId).sort(), ["legacy", "scratch"]);
    assert.ok(calls.every((call) => call.enabled === false));
    assert.match(document.querySelector('[data-testid="skill-curator-bulk-notice"]')?.textContent ?? "", /Disabled 1; could not disable scratch\./u, "a failure is named and the rest are still disabled");
  } finally {
    await env.dispose();
  }
});
