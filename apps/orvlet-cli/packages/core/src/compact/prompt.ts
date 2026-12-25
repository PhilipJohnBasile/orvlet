import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";

const NO_TOOLS_PREAMBLE = `CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.

- Do NOT use Read, Bash, Grep, Glob, Edit, Write, or ANY other tool.
- You already have all the context you need in the conversation above.
- Tool calls will be REJECTED and will waste your only turn — you will fail the task.
- Your entire response must be plain text: an <analysis> block followed by a <summary> block.

`;

const NO_TOOLS_TRAILER =
  "\n\nREMINDER: Do NOT call any tools. Respond with plain text only — " +
  "an <analysis> block followed by a <summary> block. Tool calls will be rejected and you will fail the task.";

// The editable default lives in @orvlet/shared/prompt-templates (specs/prompt-templates.md).
const BASE_COMPACT_PROMPT = promptTemplateDefault("compaction");

/**
 * The compaction request. `template` is the user's "Compaction summary" override
 * (specs/prompt-templates.md); an empty one uses the default. The no-tools preamble and trailer
 * are always sent.
 */
export function buildCompactPrompt(customInstructions: string | undefined, template?: string): string {
  const customInstructionBlock = customInstructions?.trim()
    ? `\n\nAdditional Instructions:\n${customInstructions}`
    : "";
  const instructions = template?.trim() ? template : BASE_COMPACT_PROMPT;

  return `${NO_TOOLS_PREAMBLE}${instructions}${customInstructionBlock}${NO_TOOLS_TRAILER}`;
}

const SNAPSHOT_TAG_NAMES = ["summary", "analysis", "state_snapshot"] as const;

/** True when `text` ends mid-XML tag (an unclosed `<tag...` without a closing `>`). */
export function endsInsideTag(text: string): boolean {
  const lastOpen = text.lastIndexOf("<");
  if (lastOpen < 0) return false;
  const lastClose = text.lastIndexOf(">");
  if (lastClose > lastOpen) return false;
  return /^<\/?[a-zA-Z_][\w:-]*(?:\s[^<>]*)?$/.test(text.slice(lastOpen));
}

/**
 * True when a compaction summary ends mid-tag or leaves an opened `<summary>`, `<analysis>`, or
 * `<state_snapshot>` block unclosed (`specs/qwen-execution-hardening.md`).
 */
export function hasUnclosedStateSnapshot(text: string | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trimEnd();
  if (endsInsideTag(trimmed)) return true;
  for (const tag of SNAPSHOT_TAG_NAMES) {
    const openRe = new RegExp(`<${tag}(?:\\s[^>]*)?>`, "gi");
    const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
    let opens = 0;
    let closes = 0;
    while (openRe.exec(trimmed)) opens += 1;
    while (closeRe.exec(trimmed)) closes += 1;
    if (opens > closes) return true;
  }
  return false;
}

export function formatCompactSummary(text: string | undefined): string {
  let formatted = text?.trim() ?? "";
  if (!formatted) return "";

  formatted = formatted.replace(/<analysis>[\s\S]*?<\/analysis>/, "");
  const summaryMatch = formatted.match(/<summary>([\s\S]*?)<\/summary>/);
  if (summaryMatch) {
    const summary = summaryMatch[1] || "";
    formatted = formatted.replace(/<summary>[\s\S]*?<\/summary>/, `Summary:\n${summary.trim()}`);
  }

  return formatted.replace(/\n\n+/g, "\n\n").trim();
}

export function buildCompactSummaryMessage(
  summary: string,
  options: {
    recentMessagesPreserved?: boolean;
    replStateCleared?: boolean;
    suppressFollowup?: boolean;
    transcriptPath?: string;
  } = {},
): string {
  let message = `Earlier turns in this conversation were compacted to free context space. The summary below captures the prior work.

${formatCompactSummary(summary)}`;

  if (options.transcriptPath) {
    message += `\n\nFor exact pre-compaction output (such as verbatim code, logs, or error traces), inspect the full saved transcript at: ${options.transcriptPath}`;
  }

  if (options.recentMessagesPreserved) {
    message += "\n\nRecent messages are preserved verbatim.";
  }

  if (options.replStateCleared) {
    message +=
      "\n\nYour REPL VM state was reset during compaction, so redefine any in-memory variables you still require.";
  }

  if (options.suppressFollowup) {
    message +=
      "\nResume the unfinished task immediately without asking follow-up questions, mentioning compaction, or repeating the summary.";
  }

  return message;
}
