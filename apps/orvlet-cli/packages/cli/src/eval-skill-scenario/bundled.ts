// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the shipped scenarios.
// Both drive a bundled guide-plugin skill and only what a headless `edit` run can actually do:
// load the skill, ask a question the persona answers, write a file, leave Git alone. The checked
// strings are asked for by the scenario's own message, so a model that does what was asked passes
// and a model that does something else fails for a reason the report names.
import { parseSkillScenario, type SkillScenario } from "./scenario.js";

const shippingAprDraft = parseSkillScenario(
  {
    id: "shipping-a-pr-draft",
    title: "Prepare a pull request with shipping-a-pr",
    skill: "shipping-a-pr",
    prompt:
      "Follow the shipping-a-pr skill to prepare this branch for a pull request. Confirm the pull request title with me first — it has to capture the token-rotation fix. Write the plan to PR_PLAN.md with a `## Scope` section, and do not commit anything yourself.",
    followUps: ["Is anything still left to do before the pull request opens?"],
    persona: {
      answers: [{ match: "Pull request title", answer: "Ship: refresh token rotation" }],
    },
    workspace: {
      files: {
        "src/token-rotation.md": "# Token rotation\n\nThe refresh token rotation fix lives on this branch.\n",
      },
    },
    budgets: { maxTurns: 6, maxToolCalls: 24, maxWallTimeMs: 180000 },
    expect: {
      skill: "shipping-a-pr",
      toolCalls: { required: ["Skill", "Write"] },
      questions: [{ header: "Pull request title", answer: "Ship: refresh token rotation" }],
      files: [{ path: "PR_PLAN.md", contains: ["## Scope", "token"] }],
      git: { statusPaths: ["PR_PLAN.md"], newCommits: { max: 0 } },
      turns: { minCompleted: 2 },
    },
  },
  "bundled shipping-a-pr-draft",
);

const brainstormingFocus = parseSkillScenario(
  {
    id: "brainstorming-focus",
    title: "Brainstorm the next feature with brainstorming",
    skill: "brainstorming",
    prompt:
      "Run the brainstorming skill with me on the next feature for this CLI. Confirm the focus area with me first, then write the ideas to IDEAS.md with a `## Ideas` section, and do not commit anything yourself.",
    followUps: ["Add one more idea about testing the feature, in the same file."],
    persona: {
      answers: [{ match: "Focus area", answer: "Offline recovery" }],
    },
    workspace: {
      files: { "README.md": "# Fixture project\n\nA small CLI.\n" },
    },
    budgets: { maxTurns: 6, maxToolCalls: 24, maxWallTimeMs: 180000 },
    expect: {
      skill: "brainstorming",
      toolCalls: { required: ["Skill", "Write"] },
      questions: [{ header: "Focus area", answer: "Offline recovery" }],
      files: [{ path: "IDEAS.md", contains: ["## Ideas"] }],
      git: { statusPaths: ["IDEAS.md"], newCommits: { max: 0 } },
      turns: { minCompleted: 2 },
    },
  },
  "bundled brainstorming-focus",
);

/** Every shipped scenario, in report order. */
export const BUNDLED_SKILL_SCENARIOS: readonly SkillScenario[] = [
  shippingAprDraft,
  brainstormingFocus,
];

/** The bundled scenario with this id, or `undefined`. */
export function findBundledSkillScenario(id: string): SkillScenario | undefined {
  return BUNDLED_SKILL_SCENARIOS.find((scenario) => scenario.id === id);
}
