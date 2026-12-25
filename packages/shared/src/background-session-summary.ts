// A local, extractive summary of one idle background session for its peek panel (row 2776).
// Pure and network-free: it reads only the transcript the Host already owns.
export interface BackgroundSessionSummaryMessage {
  role: "user" | "assistant";
  text: string;
}

export const BACKGROUND_SESSION_SUMMARY_MAX_CHARS = 1_200;
const TASK_MAX = 300;
const LATEST_MAX = 700;

function firstLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

/** At most `limit` characters, cut at a word boundary and marked as cut. */
function clip(value: string, limit: number): string {
  const text = value.trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const boundary = cut.lastIndexOf(" ");
  return `${(boundary > limit * 0.6 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}

/**
 * "Task: … / Latest: … / Session: N messages." The task is the first user message, the latest is
 * the last assistant message. No model and no network call is involved.
 */
export function summarizeBackgroundSession(messages: readonly BackgroundSessionSummaryMessage[]): string {
  const userMessages = messages.filter((message) => message.role === "user");
  const assistantMessages = messages.filter((message) => message.role === "assistant");
  const task = userMessages[0]?.text ? clip(firstLine(userMessages[0].text), TASK_MAX) : "";
  const latest = assistantMessages.at(-1)?.text ? clip(firstLine(assistantMessages.at(-1)!.text), LATEST_MAX) : "";
  const lines: string[] = [];
  if (task) lines.push(`Task: ${task}`);
  if (latest) lines.push(`Latest: ${latest}`);
  lines.push(`Session: ${messages.length} message${messages.length === 1 ? "" : "s"} (${userMessages.length} from you, ${assistantMessages.length} from the agent).`);
  return clip(lines.join("\n"), BACKGROUND_SESSION_SUMMARY_MAX_CHARS);
}
