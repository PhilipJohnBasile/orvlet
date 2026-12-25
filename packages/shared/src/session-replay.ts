// Session record and replay (specs/session-replay.md): a task's persisted messages turned into a
// read-only timeline of steps, and the validation of replay files. Pure: no file system, process,
// model or tool access. The Host reads the snapshots and calls buildSessionReplay; the UI plays it.
import type { OrvletPersistedMessage, OrvletPersistedToolCall } from "./orvlet-task-types-core.js";
import { replayDiffFiles } from "./session-replay-diff.js";
import {
  isRecord,
  readString,
  SESSION_REPLAY_FORMAT,
  SESSION_REPLAY_LIMITS,
  SESSION_REPLAY_VERSION,
  shortenReplayText,
  stringifyValue,
  toolNameOf,
  type SessionReplay,
  type SessionReplayStep,
  type SessionReplayToolStatus,
  type SessionReplaySubagentInput,
  type BuildSessionReplayInput,
} from "./session-replay-model.js";

export * from "./session-replay-model.js";
export { replayDiffFiles } from "./session-replay-diff.js";

type StepDraft = SessionReplayStep extends infer S
  ? S extends SessionReplayStep
    ? Omit<S, "index" | "depth">
    : never
  : never;

interface ToolDraftGroup {
  /** Tool call id when the persisted call carries one. */
  callId?: string;
  steps: StepDraft[];
}

function toolCallIdOf(tool: OrvletPersistedToolCall): string | undefined {
  for (const source of [tool.raw, isRecord(tool.raw) ? tool.raw.metadata : undefined]) {
    const id = readString(source, "callId") ?? readString(source, "toolCallId") ?? readString(source, "tool_call_id");
    if (id) return id;
  }
  return undefined;
}

/** One-line subject of a tool call: command, file, URL, pattern or query. */
export function replayToolSubject(input: unknown): string | undefined {
  for (const key of ["command", "file_path", "path", "notebook_path", "url", "pattern", "query", "description", "prompt"]) {
    const value = readString(input, key);
    if (value) {
      const line = value.split("\n")[0]!.trim();
      return line.length > 200 ? `${line.slice(0, 199)}…` : line;
    }
  }
  return undefined;
}

function toolOutputText(tool: OrvletPersistedToolCall): string {
  const output = tool.output;
  if (typeof output === "string") return output;
  if (isRecord(output)) {
    for (const key of ["text", "output", "content", "stdout", "result"]) {
      const value = output[key];
      if (typeof value === "string") return value;
    }
  }
  return stringifyValue(output);
}

function toolStatus(tool: OrvletPersistedToolCall): SessionReplayToolStatus {
  return tool.status ?? "running";
}

function toolSteps(tool: OrvletPersistedToolCall, timestamp: number): StepDraft[] {
  const input = shortenReplayText(stringifyValue(tool.input), SESSION_REPLAY_LIMITS.inputChars);
  const output = shortenReplayText(toolOutputText(tool), SESSION_REPLAY_LIMITS.outputChars);
  const subject = replayToolSubject(tool.input);
  const shortenedByHost = (tool.snapshotRefs ?? []).some((ref) => ref.field === "output");
  const steps: StepDraft[] = [
    {
      kind: "tool",
      timestamp,
      toolName: toolNameOf(tool),
      ...(subject ? { subject } : {}),
      status: toolStatus(tool),
      input: input.text,
      ...(input.omitted ? { inputOmittedChars: input.omitted } : {}),
      output: output.text,
      ...(output.omitted ? { outputOmittedChars: output.omitted } : {}),
      ...(shortenedByHost ? { outputShortenedByHost: true as const } : {}),
      ...(tool.error ? { error: shortenReplayText(tool.error, SESSION_REPLAY_LIMITS.outputChars).text } : {}),
    },
  ];
  const diff = replayDiffFiles(tool);
  if (diff) {
    steps.push({
      kind: "diff",
      timestamp,
      toolName: toolNameOf(tool),
      files: diff.files,
      ...(diff.omittedFiles ? { omittedFiles: diff.omittedFiles } : {}),
    });
  }
  return steps;
}

function textStep(kind: "assistant", text: string, timestamp: number): StepDraft | null {
  if (!text.trim()) return null;
  const shortened = shortenReplayText(text, SESSION_REPLAY_LIMITS.textChars);
  return { kind, text: shortened.text, timestamp, ...(shortened.omitted ? { textOmittedChars: shortened.omitted } : {}) };
}

/** Steps of one message in recorded part order, grouped so a subagent can follow its tool call. */
function messageGroups(message: OrvletPersistedMessage): ToolDraftGroup[] {
  const timestamp = Number.isFinite(message.timestamp) ? message.timestamp : 0;
  if (message.syntheticTimeline) return [];
  if (message.role === "user") {
    const text = message.content;
    if (!text.trim() && !message.attachments?.length) return [];
    const attachments = (message.attachments ?? [])
      .map((attachment) => (isRecord(attachment) ? (readString(attachment, "filename") ?? readString(attachment, "fileName") ?? readString(attachment, "name")) : undefined))
      .filter((name): name is string => Boolean(name));
    return [
      {
        steps: [
          {
            kind: "user",
            text: shortenReplayText(text, SESSION_REPLAY_LIMITS.textChars).text,
            timestamp,
            ...(attachments.length ? { attachments } : {}),
          },
        ],
      },
    ];
  }
  const tools = message.tools ?? [];
  const groups: ToolDraftGroup[] = [];
  const usedTools = new Set<number>();
  const pushTool = (toolIndex: number) => {
    const tool = tools[toolIndex];
    if (!tool || usedTools.has(toolIndex)) return;
    usedTools.add(toolIndex);
    const callId = toolCallIdOf(tool);
    groups.push({ ...(callId ? { callId } : {}), steps: toolSteps(tool, timestamp) });
  };
  if (message.parts?.length) {
    for (const part of message.parts) {
      if (part.type === "content") {
        const step = textStep("assistant", part.content, timestamp);
        if (step) groups.push({ steps: [step] });
      } else if (part.type === "tool-call") pushTool(part.toolIndex);
    }
    // Tools the parts do not mention are still replayed, after the ordered ones.
    tools.forEach((_tool, index) => pushTool(index));
  } else {
    const step = textStep("assistant", message.content, timestamp);
    if (step) groups.push({ steps: [step] });
    tools.forEach((_tool, index) => pushTool(index));
  }
  return groups;
}

function subagentBlock(subagent: SessionReplaySubagentInput): { steps: StepDraft[]; omitted: number } {
  const timestamp = subagent.startedAt ?? 0;
  const start: StepDraft = {
    kind: "subagent-start",
    subagentId: subagent.childSessionId,
    agentType: subagent.agentType,
    title: subagent.title,
    timestamp,
  };
  const inner = (subagent.messages ?? []).flatMap((message) => messageGroups(message).flatMap((group) => group.steps));
  const max = SESSION_REPLAY_LIMITS.subagentSteps;
  const omitted = Math.max(0, inner.length - max);
  const kept = omitted ? inner.slice(0, max) : inner;
  const endTimestamp = kept.at(-1)?.timestamp ?? timestamp;
  const end: StepDraft = {
    kind: "subagent-end",
    subagentId: subagent.childSessionId,
    agentType: subagent.agentType,
    title: subagent.title,
    status: subagent.status,
    timestamp: endTimestamp,
    ...(subagent.summary ? { summary: shortenReplayText(subagent.summary, SESSION_REPLAY_LIMITS.textChars).text } : {}),
    ...(subagent.messages === null ? { unreadable: true as const } : {}),
  };
  return { steps: [start, ...kept, end], omitted };
}

/** Builds the replay timeline. Deterministic for the same input and `now`. */
export function buildSessionReplay(input: BuildSessionReplayInput): SessionReplay {
  const groups = input.messages.flatMap((message) => messageGroups(message));
  const subagents = (input.subagents ?? []).slice(0, SESSION_REPLAY_LIMITS.subagents);
  const omittedSubagents = Math.max(0, (input.subagents?.length ?? 0) - subagents.length);
  // Where each subagent block goes: after its tool call, else before the first later main step, else at the end.
  const afterGroup = new Map<number, SessionReplaySubagentInput[]>();
  const atEnd: SessionReplaySubagentInput[] = [];
  const beforeGroup = new Map<number, SessionReplaySubagentInput[]>();
  for (const subagent of subagents) {
    const byCall = subagent.toolCallId ? groups.findIndex((group) => group.callId === subagent.toolCallId) : -1;
    if (byCall >= 0) {
      afterGroup.set(byCall, [...(afterGroup.get(byCall) ?? []), subagent]);
      continue;
    }
    const startedAt = subagent.startedAt;
    const byTime =
      startedAt === undefined ? -1 : groups.findIndex((group) => (group.steps[0]?.timestamp ?? 0) > startedAt);
    if (byTime >= 0) beforeGroup.set(byTime, [...(beforeGroup.get(byTime) ?? []), subagent]);
    else atEnd.push(subagent);
  }
  const drafts: Array<{ step: StepDraft; depth: 0 | 1 }> = [];
  let omittedSubagentSteps = 0;
  const pushSubagents = (list: readonly SessionReplaySubagentInput[] | undefined) => {
    for (const subagent of list ?? []) {
      const block = subagentBlock(subagent);
      omittedSubagentSteps += block.omitted;
      block.steps.forEach((step, index) =>
        drafts.push({ step, depth: index === 0 || index === block.steps.length - 1 ? 0 : 1 }),
      );
    }
  };
  groups.forEach((group, index) => {
    pushSubagents(beforeGroup.get(index));
    for (const step of group.steps) drafts.push({ step, depth: 0 });
    pushSubagents(afterGroup.get(index));
  });
  pushSubagents(atEnd);
  const max = SESSION_REPLAY_LIMITS.steps;
  const omittedSteps = Math.max(0, drafts.length - max);
  const steps = (omittedSteps ? drafts.slice(0, max) : drafts).map(
    ({ step, depth }, index) => ({ ...step, index, depth }) as SessionReplayStep,
  );
  const recordedAt = input.messages.reduce((latest, message) => Math.max(latest, message.timestamp || 0), 0);
  const omitted = {
    ...(omittedSteps ? { steps: omittedSteps } : {}),
    ...(omittedSubagents ? { subagents: omittedSubagents } : {}),
    ...(omittedSubagentSteps ? { subagentSteps: omittedSubagentSteps } : {}),
  };
  return {
    format: SESSION_REPLAY_FORMAT,
    version: SESSION_REPLAY_VERSION,
    title: input.title,
    taskId: input.taskId,
    recordedAt,
    generatedAt: input.now,
    ...(Object.keys(omitted).length ? { omitted } : {}),
    steps,
  };
}

export * from "./session-replay-file.js";
