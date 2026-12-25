import type {
  CodingAgent,
  MultiTurnTask,
  SimulatedUser,
  TaskResult,
  TaskWorkspace,
  TurnResult,
  TurnSpec,
} from "./types.js";

export const MULTI_TURN_BENCH_FORMAT = "orvlet.multi-turn-bench";

export const scriptedUser: SimulatedUser = {
  async next(scripted) {
    return { message: scripted, fallback: false };
  },
};

/** A model-backed user rephrases the script; empty or failed output falls back to the script. */
export function modelUser(complete: (prompt: string) => Promise<string>): SimulatedUser {
  return {
    async next(scripted, context) {
      const prompt = [
        `You are a developer talking to a coding assistant. Intent of this message: ${context.intent}.`,
        `Say the following in your own words, keeping every requirement: ${scripted}`,
        "Reply with the message only.",
      ].join("\n");
      try {
        const reply = (await complete(prompt)).trim();
        if (reply.length > 0 && reply.length <= 2000) return { message: reply, fallback: false };
      } catch {
        // A failed model user is recorded as a fallback to the script below.
      }
      return { message: scripted, fallback: true };
    },
  };
}

async function checkRequested(spec: TurnSpec, workspace: TaskWorkspace): Promise<{ missing: string[]; unwanted: string[] }> {
  const missing: string[] = [];
  const unwanted: string[] = [];
  for (const check of spec.present) {
    if (!((await workspace.read(check.file)) ?? "").includes(check.text)) missing.push(`${check.file}: ${check.text}`);
  }
  for (const check of spec.absent) {
    if (((await workspace.read(check.file)) ?? "").includes(check.text)) unwanted.push(`${check.file}: ${check.text}`);
  }
  return { missing, unwanted };
}

export async function runMultiTurnTask(
  task: MultiTurnTask,
  user: SimulatedUser,
  agent: CodingAgent,
  workspace: TaskWorkspace,
): Promise<TaskResult> {
  await workspace.write(task.files);
  const history: Array<{ user: string; agent: string }> = [];
  const turns: TurnResult[] = [];
  let previouslyPassing = new Set((await workspace.runTests()).passed);
  for (const [index, spec] of task.turns.entries()) {
    const sent = await user.next(spec.message, { turnIndex: index, intent: spec.intent, history });
    const reply = await agent.act(sent.message, workspace);
    history.push({ user: sent.message, agent: reply });
    await workspace.write(spec.acceptance);
    const run = await workspace.runTests();
    const { missing, unwanted } = await checkRequested(spec, workspace);
    const regressions = [...previouslyPassing].filter((name) => !run.passed.includes(name));
    const testsPassed = run.code === 0 && run.failed.length === 0;
    const requestedPassed = missing.length === 0 && unwanted.length === 0;
    turns.push({
      turn: index + 1,
      intent: spec.intent,
      userMessage: sent.message,
      userFallback: sent.fallback,
      tests: { passed: testsPassed, code: run.code, failed: run.failed },
      requested: { passed: requestedPassed, missing, unwanted },
      regressions,
      passed: testsPassed && requestedPassed && regressions.length === 0,
    });
    previouslyPassing = new Set([...previouslyPassing, ...run.passed]);
  }
  return { id: task.id, title: task.title, turns, completed: turns.every((t) => t.passed) };
}

export function buildMultiTurnReport(tasks: TaskResult[]) {
  const all = tasks.flatMap((t) => t.turns);
  const passedTurns = all.filter((t) => t.passed).length;
  return {
    format: MULTI_TURN_BENCH_FORMAT,
    version: 1,
    summary: {
      tasks: tasks.length,
      completedTasks: tasks.filter((t) => t.completed).length,
      turns: all.length,
      passedTurns,
      turnPassRate: all.length === 0 ? null : Number((passedTurns / all.length).toFixed(4)),
      regressions: all.reduce((n, t) => n + t.regressions.length, 0),
      userFallbacks: all.filter((t) => t.userFallback).length,
    },
    tasks,
  };
}

/** The shipped reference agent: applies the known-good edit of each turn, in order. */
export function referenceAgent(task: MultiTurnTask, options: { skipTurns?: number[]; override?: Record<number, Record<string, string>> } = {}): CodingAgent {
  let call = 0;
  return {
    async act(_message, workspace) {
      const index = call++;
      if (options.skipTurns?.includes(index)) return "No changes made.";
      await workspace.write(options.override?.[index] ?? task.reference[index] ?? {});
      return `Applied turn ${index + 1}.`;
    },
  };
}
