// Coordinating other tasks by voice (ledger row 1891; specs/voice-conversation.md, "Coordinate other
// tasks"). Pure: the parser for what the user says, the choice of the task it names, and the sentence
// spoken for a task's status. The side effects (starting a task, steering one) belong to the voice
// task command host.
import type { AgentManagerEntry, AgentManagerStatus } from "@/agent-manager/agentManagerModel.js";
import { logger } from "@/logger.js";

export type VoiceTaskCommand =
  | { kind: "start"; prompt: string }
  | { kind: "status"; target: string | null }
  | { kind: "steer"; target: string; message: string };

/** Longest text spoken back or sent on, so a mis-heard run-on cannot become a huge prompt. */
const MAX_COMMAND_CHARS = 2_000;

function normalizeSpeech(text: string): string {
  return text
    .toLowerCase()
    .replace(/[“”"]/gu, "")
    .replace(/[’']/gu, "'")
    .replace(/[.,!?;]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

const SELF_WORDS = new Set(["this", "current", "the current", "open", "this one"]);

/**
 * The task command in an utterance, or null for an ordinary message to the open task. Every pattern
 * names a "task" so a sentence such as "tell the user to wait" is never taken for a command. The whole
 * utterance must match; nothing is guessed from a fragment.
 */
export function parseVoiceTaskCommand(utterance: string): VoiceTaskCommand | null {
  const original = utterance.trim().replace(/\s+/gu, " ");
  if (!original || original.length > MAX_COMMAND_CHARS) return null;
  const text = normalizeSpeech(original);
  // The original casing and punctuation of the payload text are kept; patterns are matched case-insensitively.
  const payloadOf = (captured: string): string => {
    const index = text.indexOf(captured);
    const start = index >= 0 ? index : 0;
    return original.slice(start, start + captured.length).trim().replace(/[.!]+$/u, "");
  };

  let match = /^(?:please |can you |could you )?(?:start|create|open|begin|kick off|spin up|launch) (?:a |an |another )?(?:new )?task (?:to |for |about |that |called |named |: ?)?(.+)$/u.exec(text);
  if (!match) match = /^(?:please )?new task[,:]? (?:to )?(.+)$/u.exec(text);
  if (match?.[1]) {
    const prompt = payloadOf(match[1]);
    return prompt ? { kind: "start", prompt } : null;
  }

  match = /^(?:which|what) tasks (?:are|is) (?:running|working|active|waiting|going)(?: right now| now)?$/u.exec(text);
  if (match) return { kind: "status", target: null };
  match = /^(?:what(?:'s| is)|how(?:'s| is)) (?:the )?(?:status|progress|state)(?: of| on| for) (?:the )?(?:task )?(?:called |named )?(.+?)(?: task)?$/u.exec(text);
  if (match?.[1] && /\btask\b/u.test(text)) return { kind: "status", target: match[1] };
  match = /^how(?:'s| is) (?:the )?(.+?) task (?:going|doing|coming along)$/u.exec(text);
  if (match?.[1]) return { kind: "status", target: match[1] };
  match = /^(?:check|report)(?: on)? (?:the )?(.+?) task$/u.exec(text);
  if (match?.[1]) return { kind: "status", target: match[1] };
  match = /^(?:check|report)(?: on)? (?:the )?task (?:called |named )?(.+)$/u.exec(text);
  if (match?.[1]) return { kind: "status", target: match[1] };

  match = /^(?:please )?(?:tell|ask|have|message) (?:the )?(.+?) task (?:to |that )(.+)$/u.exec(text);
  if (!match) match = /^(?:please )?(?:steer|redirect|nudge) (?:the )?(.+?) task (?:to |so it |toward |towards )(.+)$/u.exec(text);
  if (!match) match = /^(?:please )?(?:tell|ask|message) task (?:called |named )?(.+?) (?:to |that )(.+)$/u.exec(text);
  if (match?.[1] && match[2]) {
    const message = payloadOf(match[2]);
    return message ? { kind: "steer", target: match[1], message } : null;
  }
  return null;
}

export interface VoiceTaskCandidate {
  taskId: string;
  title: string;
}

export type VoiceTaskTargetResolution =
  | { kind: "match"; task: VoiceTaskCandidate }
  | { kind: "ambiguous"; options: VoiceTaskCandidate[] }
  | { kind: "none" };

function words(text: string): string[] {
  return normalizeSpeech(text).split(/[^a-z0-9]+/u).filter((word) => word.length > 0 && word !== "the");
}

/**
 * The task a spoken name refers to. "This"/"current"/"open" mean the task the voice mode runs in.
 * Otherwise the name's words must all appear in the title: one task is a match, several is ambiguous
 * (the user is asked which), none is not found. An exact title always wins over longer ones.
 */
export function resolveVoiceTaskTarget(
  spoken: string,
  candidates: readonly VoiceTaskCandidate[],
  currentTaskId: string | null,
): VoiceTaskTargetResolution {
  const name = normalizeSpeech(spoken);
  if (SELF_WORDS.has(name)) {
    const current = candidates.find((candidate) => candidate.taskId === currentTaskId);
    return current ? { kind: "match", task: current } : { kind: "none" };
  }
  const wanted = words(name);
  if (wanted.length === 0) return { kind: "none" };
  const exact = candidates.filter((candidate) => normalizeSpeech(candidate.title) === name);
  if (exact.length === 1) return { kind: "match", task: exact[0]! };
  const matches = candidates.filter((candidate) => {
    const titleWords = new Set(words(candidate.title));
    return wanted.every((word) => titleWords.has(word));
  });
  if (matches.length === 1) return { kind: "match", task: matches[0]! };
  if (matches.length === 0) return { kind: "none" };
  return { kind: "ambiguous", options: matches.slice(0, 4) };
}

const STATUS_SENTENCE: Record<AgentManagerStatus, string> = {
  approval: "is waiting for your approval",
  question: "is waiting for your answer",
  running: "is working",
  failed: "stopped with an error",
  stopped: "was stopped",
  done: "is done",
};

/** One spoken sentence for a task: what it is doing, or how it ended. */
export function describeTaskStatusForSpeech(
  entry: Pick<AgentManagerEntry, "title" | "status" | "currentTool" | "currentStep" | "lastReply">,
): string {
  const title = entry.title.trim() || "Untitled task";
  let sentence = `${title} ${STATUS_SENTENCE[entry.status]}`;
  if (entry.status === "running" && (entry.currentTool || entry.currentStep)) {
    sentence += ` on ${entry.currentStep || entry.currentTool}`;
  }
  sentence += ".";
  if ((entry.status === "done" || entry.status === "failed") && entry.lastReply) sentence += ` ${entry.lastReply.trim()}`;
  return sentence;
}

/** The spoken answer for "which tasks are running": up to three titles, then a count. */
export function describeRunningTasksForSpeech(entries: readonly Pick<AgentManagerEntry, "title" | "status">[]): string {
  const running = entries.filter((entry) => entry.status === "running" || entry.status === "approval" || entry.status === "question");
  if (running.length === 0) return "No tasks are running.";
  const names = running.slice(0, 3).map((entry) => entry.title.trim() || "an untitled task");
  const more = running.length > 3 ? ` and ${running.length - 3} more` : "";
  return `${running.length} task${running.length === 1 ? " is" : "s are"} running: ${names.join(", ")}${more}.`;
}

/**
 * Runs a parsed command and speaks its answer, but only while voice mode is still the attempt that heard
 * the command (`isCurrent`); a runner that throws says it could not.
 */
export async function speakVoiceTaskCommand(
  run: ((command: VoiceTaskCommand) => Promise<{ spoken: string }>) | undefined,
  command: VoiceTaskCommand,
  isCurrent: () => boolean,
  say: (text: string) => void,
): Promise<void> {
  let spoken = "I couldn't do that.";
  try {
    if (run) spoken = (await run(command)).spoken;
  } catch (error) {
    logger.warn(`[voice-mode] task command failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (isCurrent()) say(spoken);
}
