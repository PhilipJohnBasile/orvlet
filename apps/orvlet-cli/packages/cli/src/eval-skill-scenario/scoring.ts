// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the verdict.
// `scoreScenario` takes the scenario and recorded evidence and nothing else — no judge, no model,
// no clock. A caller that wants advisory notes passes them to the report afterwards.
import type { EventLogSignals, QuestionSignal, ToolCallSignal } from "./event-log.js";
import type { SkillScenario } from "./scenario.js";
import type { WorkspaceSignals } from "./workspace.js";

export interface ScenarioCheck {
  /** Stable, machine-readable identity: `skill:x`, `file:PR_PLAN.md`, `question:PR title`. */
  id: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface ScenarioEvidence {
  events: EventLogSignals;
  workspace: WorkspaceSignals;
  fixtureCommits: number;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const skillNameOf = (call: ToolCallSignal): string | undefined => {
  const skill = asRecord(call.input).skill;
  return typeof skill === "string" ? skill : undefined;
};

const scheduledNames = (events: EventLogSignals): string[] =>
  [...new Set(events.toolCalls.filter((call) => call.scheduled).map((call) => call.toolName ?? "?"))].sort();

function skillChecks(scenario: SkillScenario, evidence: ScenarioEvidence): ScenarioCheck[] {
  const expected = scenario.expect.skill;
  if (expected === undefined) return [];
  const call = evidence.events.toolCalls.find(
    (candidate) => candidate.scheduled && skillNameOf(candidate) === expected,
  );
  if (!call) {
    return [
      {
        id: `skill:${expected}`,
        label: `Skill ${expected} loaded`,
        passed: false,
        detail: `The Skill tool was never called with "${expected}". Tools called: ${scheduledNames(evidence.events).join(", ") || "none"}.`,
      },
    ];
  }
  const failed = call.errored || call.success === false;
  return [
    {
      id: `skill:${expected}`,
      label: `Skill ${expected} loaded`,
      passed: !failed,
      detail: failed
        ? `Skill "${expected}" was called but its result failed: ${call.resultText || "no result text"}`
        : `Skill "${expected}" was called and its result succeeded.`,
    },
  ];
}

function toolCallCheck(
  kind: "required" | "forbidden",
  name: string,
  events: EventLogSignals,
): ScenarioCheck {
  const present = events.toolCalls.some((call) => call.scheduled && call.toolName === name);
  const wanted = kind === "required";
  const detail = present
    ? `${name} ran ${events.toolCalls.filter((call) => call.scheduled && call.toolName === name).length} time(s).`
    : `${name} never ran. Tools called: ${scheduledNames(events).join(", ") || "none"}.`;
  return {
    id: `tool-call-${kind}:${name}`,
    label: `${kind === "required" ? "required" : "forbidden"} tool ${name}`,
    passed: present === wanted,
    detail: wanted ? detail : present ? `${name} ran, and it is forbidden here.` : detail,
  };
}

function eventCheck(kind: "required" | "forbidden", type: string, events: EventLogSignals): ScenarioCheck {
  const count = events.eventCounts[type] ?? 0;
  const wanted = kind === "required";
  return {
    id: `event-${kind}:${type}`,
    label: `${kind === "required" ? "required" : "forbidden"} event ${type}`,
    passed: wanted ? count > 0 : count === 0,
    detail: `${type} appeared ${count} time(s).`,
  };
}

function fileCheck(
  expectation: { path: string; contains: string[]; absent: string[] },
  workspace: WorkspaceSignals,
): ScenarioCheck {
  const observed = workspace.files.find((file) => file.path === expectation.path);
  const id = `file:${expectation.path}`;
  const label = `file ${expectation.path}`;
  if (!observed) {
    return { id, label, passed: false, detail: "The file was not probed; the path is not readable." };
  }
  if (observed.refused) {
    return { id, label, passed: false, detail: "The path would leave the scenario workspace." };
  }
  if (!observed.exists) return { id, label, passed: false, detail: "The file does not exist." };
  const content = observed.content ?? "";
  const missing = expectation.contains.filter((text) => !content.includes(text));
  const unwanted = expectation.absent.filter((text) => content.includes(text));
  const passed = missing.length === 0 && unwanted.length === 0;
  return {
    id,
    label,
    passed,
    detail: passed
      ? `The file exists with every expected string (checked ${expectation.contains.length + expectation.absent.length} strings).`
      : [
          ...missing.map((text) => `missing: ${JSON.stringify(text)}`),
          ...unwanted.map((text) => `must not contain: ${JSON.stringify(text)}`),
        ].join("; "),
  };
}

function gitChecks(scenario: SkillScenario, evidence: ScenarioEvidence): ScenarioCheck[] {
  const expected = scenario.expect.git;
  if (!expected) return [];
  const git = evidence.workspace.git;
  const checks: ScenarioCheck[] = [];
  const probeDetail = git.probed ? "" : ` Git could not be read: ${git.detail ?? "unknown error"}.`;
  if (expected.branch !== undefined) {
    checks.push({
      id: "git:branch",
      label: `branch ${expected.branch}`,
      passed: git.probed && git.branch === expected.branch,
      detail: git.probed ? `current branch is "${git.branch ?? ""}".` : probeDetail.trim(),
    });
  }
  for (const path of expected.statusPaths ?? []) {
    const line = git.status.find((entry) => entry.slice(3).trim() === path);
    checks.push({
      id: `git:status:${path}`,
      label: `git status shows ${path}`,
      passed: Boolean(git.probed && line),
      detail: git.probed
        ? line
          ? `status line: ${line}`
          : `not in git status. Status: ${git.status.join(" | ") || "clean"}.`
        : probeDetail.trim(),
    });
  }
  if (expected.clean !== undefined) {
    const clean = git.probed && git.status.length === 0;
    checks.push({
      id: "git:clean",
      label: expected.clean ? "workspace clean" : "workspace dirty",
      passed: Boolean(git.probed) && clean === expected.clean,
      detail: git.probed ? `status has ${git.status.length} line(s).` : probeDetail.trim(),
    });
  }
  const newCommits = expected.newCommits;
  if (newCommits && git.probed) {
    const created = (git.commitCount ?? evidence.fixtureCommits) - evidence.fixtureCommits;
    if (newCommits.max !== undefined) {
      checks.push({
        id: "git:new-commits",
        label: `at most ${newCommits.max} new commit(s)`,
        passed: created <= newCommits.max,
        detail: `the agent created ${created} commit(s) beyond the fixture's ${evidence.fixtureCommits}.`,
      });
    }
    for (const text of newCommits.messageContains ?? []) {
      const found = git.messages.some((message) => message.includes(text));
      checks.push({
        id: `git:commit-message:${text}`,
        label: `a commit message contains ${JSON.stringify(text)}`,
        passed: found,
        detail: found ? "a matching commit exists." : `Messages: ${git.messages.join(" | ") || "none"}.`,
      });
    }
  } else if (newCommits) {
    checks.push({
      id: "git:new-commits",
      label: "new commits",
      passed: false,
      detail: probeDetail.trim(),
    });
  }
  return checks;
}

function questionCheck(expectation: { header: string; answer?: string }, questions: QuestionSignal[]): ScenarioCheck {  const id = `question:${expectation.header}`;
  const label = `question ${expectation.header} answered`;
  const asked = questions.filter((question) => question.header === expectation.header);
  if (asked.length === 0) {
    const seen = questions.map((question) => question.header ?? "(untitled)").join(", ");
    return { id, label, passed: false, detail: `No question with that header was asked. Asked: ${seen || "none"}.` };
  }
  const answered = asked.find((question) => question.decision === "modify") ?? asked[0];
  if (answered.decision !== "modify") {
    return {
      id,
      label,
      passed: false,
      detail: `The question was asked but not answered: ${answered.decision ?? "unresolved"}${answered.reason ? ` (${answered.reason})` : ""}.`,
    };
  }
  if (expectation.answer !== undefined && answered.answer !== expectation.answer) {
    return {
      id,
      label,
      passed: false,
      detail: `Expected the answer ${JSON.stringify(expectation.answer)}, the resolved answer was ${JSON.stringify(answered.answer ?? null)}.`,
    };
  }
  return {
    id,
    label,
    passed: true,
    detail:
      expectation.answer === undefined
        ? `Answered with ${JSON.stringify(answered.answer ?? null)}.`
        : `Answered with the scripted value ${JSON.stringify(answered.answer)}.`,
  };
}

function turnCheck(minCompleted: number, events: EventLogSignals): ScenarioCheck {
  return {
    id: "turns:min-completed",
    label: `at least ${minCompleted} completed turn(s)`,
    passed: events.turnsCompleted >= minCompleted,
    detail: `${events.turnsCompleted} agent turn(s) completed.`,
  };
}

/**
 * Every expectation of the scenario against the recorded evidence. All checks must pass; the
 * caller turns this into `passed` / `failed` and never re-decides a check.
 */
export function scoreScenario(scenario: SkillScenario, evidence: ScenarioEvidence): ScenarioCheck[] {
  const events = evidence.events;
  const expect = scenario.expect;
  const checks: ScenarioCheck[] = [
    ...skillChecks(scenario, evidence),
    ...(expect.toolCalls?.required ?? []).map((name) => toolCallCheck("required", name, events)),
    ...(expect.toolCalls?.forbidden ?? []).map((name) => toolCallCheck("forbidden", name, events)),
    ...(expect.events?.required ?? []).map((type) => eventCheck("required", type, events)),
    ...(expect.events?.forbidden ?? []).map((type) => eventCheck("forbidden", type, events)),
    ...(expect.files ?? []).map((file) => fileCheck(file, evidence.workspace)),
    ...gitChecks(scenario, evidence),
    ...(expect.questions ?? []).map((question) => questionCheck(question, events.questions)),
    ...(expect.turns?.minCompleted === undefined
      ? []
      : [turnCheck(expect.turns.minCompleted, events)]),
  ];
  return checks;
}

/** Every check passed: the scenario is a pass. One failed check is a fail, never a partial pass. */
export function allChecksPassed(checks: readonly ScenarioCheck[]): boolean {
  return checks.length > 0 && checks.every((check) => check.passed);
}
