import { memo, useState } from "react";
import {
  AtSign,
  Bot,
  Cable,
  GoalIcon,
  MessagesSquare,
  Quote,
  ScrollText,
  SquareSlash,
  WandSparkles,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { FileDisplayInline } from "@/lib/fileDisplay.js";
import { isTrustedPluginIconSource } from "@/lib/pluginIconSource.js";
import { usePluginReferenceIconProjection } from "@/v4/pluginReferenceIconContext.js";
import {
  getPromptMentionVariantClassName,
  PROMPT_MENTION_BASE_CLASS_NAME,
} from "@/mentions/mentionChip.js";
import {
  formatSkillMentionDisplayLabel,
  parseMentionMarkdown,
} from "@/mentions/mentionMarkdown.js";
import { parseV4VisibleSlashCommand } from "@/v4/slashCommands.js";
import { splitGoalCommandBudget } from "@/v4/conversationGoalSummaryModel.js";
import { splitLeadingUserQuote } from "@/v4/userQuotePreview.js";

const GOAL_QUERY_TOKEN_PATTERN = /^(\s*)(\/(?:goal|target))(?=\s|$)([\s\S]*)$/i;
const EMPTY_ATTACHMENTS: readonly unknown[] = [];

interface V4UserInputGoalQueryDisplay {
  leadingText: string;
  commandText: string;
  trailingText: string;
}

/**
 * Only the entry point consumes the goal query; ordinary original text and same-named text that carries attachments stay unchanged.
 * Reason: A user message cannot be re-derived as command intent merely by containing `/goal`; otherwise text prompts
 * would be wrongly rendered as goal control commands after hiding the add-on blocks.
 */
function parseV4UserInputGoalQuery(
  text: string,
  attachments: readonly unknown[] = EMPTY_ATTACHMENTS,
  contextAttachmentCount = 0,
): V4UserInputGoalQueryDisplay | null {
  const command = parseV4VisibleSlashCommand(text, attachments, {
    contextAttachmentCount,
  });
  if (!command || command.kind === "compact") return null;

  const match = GOAL_QUERY_TOKEN_PATTERN.exec(text);
  if (!match) return null;
  return {
    leadingText: match[1] ?? "",
    commandText: match[2] ?? "",
    trailingText: match[3] ?? "",
  };
}

type V4UserInputMentionPart = ReturnType<typeof parseMentionMarkdown>[number];

function normalizeCommandMentionLabel(label: string): string {
  return label.trim().replace(/^\/+/, "").toLowerCase();
}

function mentionClassName(category: Parameters<typeof getPromptMentionVariantClassName>[0]) {
  return cn(
    "mx-0.5 max-w-full",
    PROMPT_MENTION_BASE_CLASS_NAME,
    // The userInput original text uses text-ui-base, consistent with the assistant source.
    "text-ui-base leading-6",
    getPromptMentionVariantClassName(category),
  );
}

/** Scrolls the quoted row of this conversation into view and highlights it briefly (row 1680). */
export function revealQuotedReplyRow(rowId: number): boolean {
  const row = document.querySelector<HTMLElement>(`[data-row-id="${rowId}"]`);
  if (!row) return false;
  row.scrollIntoView({ block: "center", behavior: "smooth" });
  row.setAttribute("data-quote-highlight", "true");
  window.setTimeout(() => row.removeAttribute("data-quote-highlight"), 1600);
  return true;
}

function V4UserInputMention({
  part,
  authoritativeGoal,
  pluginIcon,
}: {
  part: Exclude<V4UserInputMentionPart, { type: "text" }>;
  authoritativeGoal: boolean;
  pluginIcon?: string;
}) {
  if (part.type === "file" || part.type === "directory") {
    return (
      <span className={mentionClassName("files")}>
        <FileDisplayInline
          path={part.label}
          options={{
            className: "inline-flex min-w-0 max-w-full items-center gap-1 align-middle",
            iconSize: 16,
            kind: part.type === "directory" ? "directory" : "file",
            fileNameClassName: "truncate text-ui-base leading-6 font-medium text-current",
          }}
        />
      </span>
    );
  }

  if (part.type === "skill") {
    return (
      <span className={mentionClassName("skills")}>
        <WandSparkles aria-hidden="true" className="size-4 shrink-0" />
        {formatSkillMentionDisplayLabel(part.label)}
      </span>
    );
  }

  if (part.type === "session") {
    return (
      <span className={mentionClassName("sessions")}>
        <MessagesSquare aria-hidden="true" className="size-4 shrink-0" />
        {part.label}
      </span>
    );
  }

  if (part.type === "plugin") {
    // The plugin is referenced in the bubble chip: without entering the file branch, the external link cannot be opened.
    return (
      <span className={mentionClassName("plugins")} data-plugin-mention-id={part.pluginId}>
        <PluginUserMessageIcon src={pluginIcon} />
        {part.label}
      </span>
    );
  }

  if (part.type === "context") {
    return (
      <span className={mentionClassName("context")}>
        <AtSign aria-hidden="true" className="size-4 shrink-0" />
        {part.label}
      </span>
    );
  }

  if (part.type === "quote") {
    // Row 1680: the link back to the quoted reply scrolls that row into view and flashes it.
    return (
      <button
        type="button"
        className={cn(mentionClassName("context"), "cursor-pointer")}
        data-quoted-reply-row={part.rowId}
        title="Show the quoted reply"
        onClick={() => revealQuotedReplyRow(part.rowId)}
      >
        <Quote aria-hidden="true" className="size-4 shrink-0" />
        {part.label}
      </button>
    );
  }

  if (part.type === "subagent") {
    return (
      <span className={mentionClassName("subagents")}>
        <Bot aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.5} />
        {part.label}
      </span>
    );
  }

  const commandName = normalizeCommandMentionLabel(part.label);
  if ((commandName === "goal" || commandName === "target") && !authoritativeGoal) {
    // The old pure-text sniffing treated an ordinary prompt with an attached `/goal` as also containing a control command.
    // In V4, only the goal token sent by the first entry confirmation is allowed to use the special UI; the rest must keep the user's original text.
    return `/${part.label}`;
  }

  return (
    <span
      {...(authoritativeGoal ? { "data-v4-user-input-command": "goal" } : {})}
      className={mentionClassName("commands")}
    >
      {commandName === "goal" || commandName === "target" ? (
        <GoalIcon aria-hidden="true" className="size-4 shrink-0" />
      ) : commandName === "compact" ? (
        <ScrollText aria-hidden="true" className="size-4 shrink-0" />
      ) : (
        <SquareSlash aria-hidden="true" className="size-4 shrink-0" />
      )}
      {/* authoritative goal Use the original slash token Reacting, causing users to repeated exposure to the bubble
          Control of the language. tag retained Goal Linguistic, just ignoring `/`;Copying, editing and protocols are still using the original row.text. */}
      {part.label}
    </span>
  );
}

function PluginUserMessageIcon({ src }: { src?: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = isTrustedPluginIconSource(src) && failedSrc !== src;

  if (!showImage) {
    return <Cable aria-hidden="true" className="size-4 shrink-0" />;
  }

  return (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      draggable={false}
      data-plugin-mention-icon="true"
      className="inline-block size-4 shrink-0 rounded-sm object-contain align-middle"
      onError={() => setFailedSrc(src ?? null)}
    />
  );
}

export const ConversationUserInputContent = memo(function ConversationUserInputContent({
  text,
  attachments = EMPTY_ATTACHMENTS,
  contextAttachmentCount = 0,
}: {
  text: string;
  attachments?: readonly unknown[];
  contextAttachmentCount?: number;
}) {
  const pluginIconProjection = usePluginReferenceIconProjection();
  const goalQuery = parseV4UserInputGoalQuery(text, attachments, contextAttachmentCount);
  // A goal with budget flags reads as `Goal · 50K tokens · $0.001` and its objective; the message's
  // own text (copy, edit, protocol) is unchanged (specs/model-cost-and-budgets.md "Goal budget").
  const goalBudget = goalQuery ? splitGoalCommandBudget(goalQuery.trailingText) : null;
  if (goalQuery && goalBudget) {
    return (
      <>
        <UserInputParts
          text={`${goalQuery.leadingText}${goalQuery.commandText}`}
          authoritativeGoal
          pluginIconProjection={pluginIconProjection}
        />
        <span
          className="mx-0.5 text-ui-base leading-6 text-foreground-subtle"
          data-v4-goal-budget="true"
          title={goalBudget.flags}
        >
          {goalBudget.budget}
        </span>
        {goalBudget.leadingSpace || " "}
        <UserInputParts
          text={goalBudget.objective}
          authoritativeGoal={false}
          pluginIconProjection={pluginIconProjection}
        />
      </>
    );
  }
  // Row 2439: a message that starts with a quoted reference shows the quote as a compact preview above its own text.
  const { quote, rest } = goalQuery ? { quote: null, rest: text } : splitLeadingUserQuote(text);
  if (quote !== null) {
    return (
      <>
        <UserQuotePreview quote={quote} />
        <UserInputParts text={rest} authoritativeGoal={false} pluginIconProjection={pluginIconProjection} />
      </>
    );
  }
  return (
    <UserInputParts
      text={text}
      authoritativeGoal={goalQuery !== null}
      pluginIconProjection={pluginIconProjection}
    />
  );
});

/** The quoted reference of a sent message: three lines, expanded on click. */
function UserQuotePreview({ quote }: { quote: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <blockquote
      className={cn("my-1 block cursor-pointer border-border border-l-2 pl-2 text-foreground-subtle whitespace-pre-wrap", !expanded && "max-h-[4.5rem] overflow-hidden")}
      data-user-quote-preview={expanded ? "expanded" : "compact"}
      title={expanded ? "Collapse the quote" : "Show the whole quote"}
      onClick={() => setExpanded((value) => !value)}
    >
      {quote}
    </blockquote>
  );
}

function UserInputParts({
  text,
  authoritativeGoal,
  pluginIconProjection,
}: {
  text: string;
  authoritativeGoal: boolean;
  pluginIconProjection: ReturnType<typeof usePluginReferenceIconProjection>;
}) {
  const parts = parseMentionMarkdown(text);
  const authoritativeGoalPartIndex = authoritativeGoal
    ? parts.findIndex(
        (part) =>
          part.type === "command" &&
          ["goal", "target"].includes(normalizeCommandMentionLabel(part.label)),
      )
    : -1;

  return (
    <>
      {parts.map((part, index) => {
        if (part.type === "text") {
          return part.text;
        }

        return (
          <V4UserInputMention
            key={`${part.type}-${index}`}
            part={part}
            authoritativeGoal={index === authoritativeGoalPartIndex}
            pluginIcon={
              part.type === "plugin" && part.pluginId
                ? pluginIconProjection?.iconByPluginId.get(part.pluginId)
                : undefined
            }
          />
        );
      })}
    </>
  );
}
