import { z } from "zod";
import { key } from "@orvlet/shared/server-workflows";
import type { ServerWorkflowEngine } from "@orvlet/services/server-workflows";

const empty = z.strictObject({});
const byId = z.strictObject({ id: key });
export const workflowCommands = {
  start: z.strictObject({ workflow: key, idempotencyKey: key }),
  list: empty,
  show: byId,
  signal: z.strictObject({ channel: key, signalKey: key, payload: z.json() }),
  resume: byId,
  cancel: byId,
  questions: z.union([empty, z.strictObject({ id: key, questionId: key, answer: z.json() })]),
  hooks: empty,
  store: z.discriminatedUnion("op", [
    z.strictObject({ op: z.literal("list"), namespace: key }),
    z.strictObject({ op: z.enum(["get", "delete"]), namespace: key, name: key }),
    z.strictObject({ op: z.literal("set"), namespace: key, name: key, value: z.json() }),
  ]),
};
export type WorkflowCommand = keyof typeof workflowCommands;
export async function workflowCommand(
  engine: ServerWorkflowEngine,
  command: WorkflowCommand,
  args: unknown,
) {
  switch (command) {
    case "start": {
      const a = workflowCommands.start.parse(args);
      return engine.start(a.workflow, a.idempotencyKey);
    }
    case "list":
      empty.parse(args);
      return engine.list();
    case "hooks":
      empty.parse(args);
      return engine.hooks();
    case "show":
    case "resume":
    case "cancel":
      return engine[command](byId.parse(args).id);
    case "questions": {
      const a = workflowCommands.questions.parse(args);
      return "id" in a
        ? engine.answerQuestion(a.id, a.questionId, a.answer)
        : (await engine.list()).filter((r) => r.status === "waiting_question");
    }
    case "signal": {
      const a = workflowCommands.signal.parse(args);
      return engine.signal(a.channel, a.signalKey, a.payload);
    }
    case "store": {
      const a = workflowCommands.store.parse(args);
      if (a.op === "list") return engine.entries(a.namespace);
      if (a.op === "set") return engine.set(a.namespace, a.name, a.value);
      return engine[a.op](a.namespace, a.name);
    }
    default:
      throw Error("Unknown workflow command");
  }
}

/** Handle arguments following the workflow command group. */
export async function runWorkflowCommand(engine: ServerWorkflowEngine, argv: readonly string[]) {
  const [command, json] = argv;
  if (!command || !Object.hasOwn(workflowCommands, command) || argv.length > 2)
    throw Error("Expected workflow <command> [JSON object]");
  return workflowCommand(
    engine,
    command as WorkflowCommand,
    json === undefined ? {} : JSON.parse(json),
  );
}

export interface WorkflowCliCommandContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly engine: ServerWorkflowEngine;
}

/** Light dispatch supplies an authenticated owner and arguments after the workflow group. */
export async function runWorkflowCliCommand(context: WorkflowCliCommandContext): Promise<number> {
  try {
    const result = await runWorkflowCommand(context.engine, context.argv);
    context.stdout.write(`${JSON.stringify(result ?? null)}\n`);
    return 0;
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : "Workflow command failed"}\n`);
    return 1;
  }
}
