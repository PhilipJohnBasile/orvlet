---
name: teamwork
description: "Use for /teamwork: an explorer maps the code, an orchestrator splits one goal into sub-tasks with exclusive file ownership, workers run in parallel with CreateWorkflow, a critic reviews their changes, then the project's checks re-run with fixes until they pass or the round cap is reached, and a report is published."
when_to_use: "Only when the user ran /teamwork or asked for a team of workers on one goal. It builds on the dynamic-workflows skill."
---

# Teamwork

`/teamwork <goal>` runs one goal as a small team with four roles: an **explorer** maps the
relevant code, an **orchestrator** splits the goal, **workers** change disjoint sets of files in
parallel, and a **critic** reviews what they did before a gate runs the project's checks until they
pass. It is a `CreateWorkflow` script; the `dynamic-workflows` skill is the authority on the
facade, phases, typed results and artifacts. This skill fixes the shape of the script.

## Before writing the script

1. Read enough of the repository to name the checks that decide the goal (§5 of the
   `dynamic-workflows` skill): the scripts in `package.json`, `Makefile` targets, the CI config or
   the README. Pick the fast check that drives the loop (usually the tests) and, when the goal
   needs it, a stronger one that runs once before the report (build, typecheck, lint). Each check
   is a `world.run` with a literal command name.
2. If you cannot find any check, say so in the script's report and in your answer; do not invent
   one. The workers still run, and the report marks the result as unverified.

## Caps

Keep these constants at the top of the script, so the user sees them in the confirmation:

- `MAX_WORKERS`: 6 (the orchestrator is told to return 2 to this many sub-tasks).
- `MAX_ROUNDS`: 3 verify-and-fix rounds. Raise it only when the user asked, never above 5.
- `CHECK_TIMEOUT_MS`: the time the slowest check needs (default 300 s).

Do not pass `max_concurrency` unless the user asked for a limit.

## Roles

- **Explorer** (read-only): maps the files and checks that matter for the goal. Its findings go
  to the orchestrator, so the plan starts from what is in the repository.
- **Orchestrator** (read-only): splits the goal into sub-tasks, each with the files it owns.
- **Workers**: one per sub-task (`worker-<id>`); each edits only its own files.
- **Critic** (read-only): reviews the goal, the plan and the workers' reports, reads the changed
  files and returns issues tied to files. Each issue goes to the worker that owns the file
  (`revise-<id>`); issues in no one's files go to one `revise-unowned`. The critic runs once, before
  the checks; the checks decide the result.

## Ownership is checked by code

The orchestrator returns `owns` for every sub-task: the workspace-relative files that worker may
change, including files it will create. The script, not a subagent, checks the plan: no file owned
twice, no sub-task without files, at most `MAX_WORKERS` sub-tasks. A plan that fails goes back to
the same orchestrator once with the conflicts; a second failure ends the run with the conflicts in
the report. Workers are told to edit only their files and to put anything else they need in
`needs` instead of editing it.

## Verify until green

After the critic's revisions, run the checks. On a failure, give the output to the worker that owns
the files named in it (match owned paths against the output); when no owner matches, give it to
one `fixer`. Run the checks again. Stop when all pass or after `MAX_ROUNDS`. The strongest check
runs for real at least once before the report, even when the fast one passed.

## Tools and approvals

The explorer, the orchestrator and the critic only read (`tools: ["Read", "Grep", "Glob"]`) and
the report writer needs no tools (`tools: []`). Workers and fixers keep the regular tools because
they edit files and run commands; they run under this task's permission mode and the command
sandbox, so their edits and commands may ask the user in this task. Do not tell the user the
confirmation approves everything.

## Report

Publish one primary Markdown artifact `teamwork-report`: the goal, the explorer's findings, the
split (sub-task, owner, files), what each worker changed and reported, the critic's issues and
what was revised, every check with its last exit code, what is still failing, and each worker's
`needs` that nobody handled. Return a short summary; the turn's walkthrough shows the files and
commands from the recorded events, so do not repeat them in prose.

## Template

Adapt the check commands, the goal text and the caps; keep the roles, the phases and the ownership
check.

<!-- compile -->
```ts
const MAX_WORKERS = 6;
const MAX_ROUNDS = 3;
const CHECK_TIMEOUT_MS = 300_000;
const GOAL = "Describe the goal here, in the user's words.";

interface Findings {
  /** Workspace-relative files that matter for the goal. */
  files: string[];
  /** What the orchestrator must know: structure, conventions, risks. */
  notes: string;
}

interface SubTask {
  /** Short id, letters, digits and dashes ("api-client"). */
  id: string;
  /** What this worker must achieve, in two or three sentences. */
  goal: string;
  /** Workspace-relative files this worker may change or create; no other worker may own them. */
  owns: string[];
  /** How the worker can tell it is done. */
  done: string;
}

interface Plan {
  /** 2 to 6 sub-tasks whose files do not overlap. */
  tasks: SubTask[];
}

interface WorkerResult {
  /** Files actually changed. */
  changed: string[];
  /** One or two sentences: what was done. */
  summary: string;
  /** Changes needed in files this worker does not own; empty when none. */
  needs: string[];
}

interface Issue {
  /** The workspace-relative file the problem is in. */
  file: string;
  /** What is wrong and what would fix it. */
  problem: string;
}

interface Critique {
  /** True when the changes meet the goal and nothing must change before the checks. */
  approved: boolean;
  /** Problems to fix; empty when approved. */
  issues: Issue[];
}

/** Paths owned twice, sub-tasks without files, and a plan that is too large. */
function ownershipProblems(plan: Plan): string[] {
  const problems: string[] = [];
  const owner = new Map<string, string>();
  if (plan.tasks.length === 0) problems.push("The plan has no sub-tasks.");
  if (plan.tasks.length > MAX_WORKERS) problems.push(`The plan has ${plan.tasks.length} sub-tasks; the limit is ${MAX_WORKERS}.`);
  for (const task of plan.tasks) {
    if (task.owns.length === 0) problems.push(`Sub-task ${task.id} owns no files.`);
    for (const path of task.owns) {
      const previous = owner.get(path);
      if (previous !== undefined) problems.push(`${path} is owned by both ${previous} and ${task.id}.`);
      else owner.set(path, task.id);
    }
  }
  return problems;
}

phase("Explore the code the goal touches");
const explorer = agent("explorer", {
  system: "You map a repository for a team. You read; you never edit.",
  tools: ["Read", "Grep", "Glob"],
});
const findings = await explorer.ask<Findings>(
  `List the files that matter for this goal and what a planner must know about them. Do not edit any file.\n\nGoal: ${GOAL}`,
);

phase("Split the goal into sub-tasks with their own files");
const orchestrator = agent("orchestrator", {
  system: "You split a software goal into independent sub-tasks for parallel workers. Every file belongs to exactly one sub-task.",
  tools: ["Read", "Grep", "Glob"],
});
let plan = await orchestrator.ask<Plan>(
  `Split this goal into 2 to ${MAX_WORKERS} sub-tasks that can be done in parallel. ` +
    `List in "owns" every file each sub-task may change or create; no file may appear twice. Do not edit any file.\n\n` +
    `Goal: ${GOAL}\nThe explorer found: ${JSON.stringify(findings)}`,
);
let problems = ownershipProblems(plan);
if (problems.length > 0) {
  plan = await orchestrator.ask<Plan>(`Your plan has these problems:\n- ${problems.join("\n- ")}\nReturn a corrected plan. Do not edit any file.`);
  problems = ownershipProblems(plan);
}
if (problems.length > 0) {
  await artifact.markdown("teamwork-report", `# Teamwork\n\nThe goal could not be split into sub-tasks with separate files:\n\n- ${problems.join("\n- ")}\n`, {
    title: "Teamwork report",
    primary: true,
  });
  return { status: "not started", problems };
}

function ownerOfFile(path: string): SubTask | undefined {
  return plan.tasks.find((task) => task.owns.includes(path));
}

function ownerOf(output: string): string | undefined {
  return plan.tasks.find((task) => task.owns.some((path) => output.includes(path)))?.id;
}

phase("Work on the sub-tasks in parallel");
const results = await Promise.all(
  plan.tasks.map((task) =>
    agent(`worker-${task.id}`, "You are one worker in a team. You change only the files you own.").ask<WorkerResult>(
      `Goal of the team: ${GOAL}\n\nYour sub-task: ${task.goal}\nDone when: ${task.done}\n` +
        `You may change or create only these files:\n- ${task.owns.join("\n- ")}\n` +
        `Do not edit any other file. If something outside them must change, describe it in "needs".`,
    ),
  ),
);

phase("Review the changes");
const critic = agent("critic", {
  system: "You review a team's changes against its goal. You read; you never edit. Report only real problems, each tied to one file.",
  tools: ["Read", "Grep", "Glob"],
});
const critique = await critic.ask<Critique>(
  `Goal: ${GOAL}\nPlan: ${JSON.stringify(plan.tasks)}\nWorker reports: ${JSON.stringify(results)}\n` +
    `Read the changed files and say whether they meet the goal. Do not edit any file.`,
);
const revisions: string[] = [];
if (!critique.approved) {
  const byOwner = new Map<string, Issue[]>();
  for (const issue of critique.issues) {
    const key = ownerOfFile(issue.file)?.id ?? "";
    byOwner.set(key, [...(byOwner.get(key) ?? []), issue]);
  }
  await Promise.all(
    [...byOwner.entries()].map(async ([id, issues]) => {
      const reviser = agent(`revise-${id === "" ? "unowned" : id}`);
      const scope = id === "" ? "" : `Change only the files owned by ${id}: ${ownerOfFile(issues[0]!.file)!.owns.join(", ")}.\n`;
      await reviser.ask(`The critic found problems in the team's changes for the goal "${GOAL}".\n${scope}Problems:\n${JSON.stringify(issues)}\nFix them.`);
      revisions.push(id === "" ? "fixer" : id);
    }),
  );
}

let lastExit = -1;
let lastOutput = "";
for (let round = 1; round <= MAX_ROUNDS; round++) {
  phase("Run the checks and fix what fails");
  const check = await world.run("npm", ["test"], { timeoutMs: CHECK_TIMEOUT_MS });
  lastExit = check.exitCode;
  lastOutput = `${check.stdout}\n${check.stderr}`.slice(-6000);
  if (check.exitCode === 0) break;
  if (round === MAX_ROUNDS) break;
  const owner = ownerOf(lastOutput);
  const fixer = owner === undefined ? agent(`fixer-${round}`) : agent(`fix-${owner}-${round}`);
  await fixer.ask(
    `The checks failed after the team's changes (round ${round} of ${MAX_ROUNDS}).\n` +
      (owner === undefined ? "" : `The failure points at files owned by ${owner}; change only those files.\n`) +
      `Output:\n${lastOutput}\nFix the cause, not the test.`,
  );
}

phase("Write the report");
const writer = agent("reporter", { system: "You write short, factual engineering reports in Markdown.", tools: [] });
const report = await writer.ask(
  `Write the teamwork report in Markdown. Goal: ${GOAL}\nExplorer: ${JSON.stringify(findings)}\nPlan: ${JSON.stringify(plan.tasks)}\n` +
    `Worker results: ${JSON.stringify(results)}\nCritic: ${JSON.stringify(critique)}\nRevised by: ${JSON.stringify(revisions)}\n` +
    `Last check: npm test exited ${lastExit}.\nLast output:\n${lastOutput}\n` +
    `Say plainly what passed, what still fails and which "needs" nobody handled. Do not edit any file.`,
);
await artifact.markdown("teamwork-report", report, { title: "Teamwork report", primary: true });
return {
  status: lastExit === 0 ? "checks passed" : "checks still failing",
  workers: plan.tasks.length,
  critic: critique.approved ? "approved" : `${critique.issues.length} issues`,
  revised: revisions,
};
```

## Adapting the template

- Replace `npm test` with the check you found. Add a second `world.run` after the loop for the
  strong tier when there is one, and include its exit code in the report.
- When sub-tasks depend on each other, keep them in one sub-task or run the dependent worker after
  the one it needs (`await` it first); two workers never share a file.
- The report writer has no tools; if the user asked for the report as a file, give it
  `tools: ["Write"]`, have it written and publish it with `artifact.file` instead.
