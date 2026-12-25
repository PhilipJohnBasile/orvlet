// Feishu card builders for the bot channel (specs/bot-channel.md, "Feishu protocol", row 1620):
// the single in-place reply card with a collapsed tool panel, the separate decision card and the
// resolved decision card. Card JSON 2.0 shapes follow @larksuiteoapi/node-sdk 1.76.0 (MIT).

export type BotReplyCardStatus = "running" | "done" | "failed" | "cancelled";

export interface BotToolSummary {
  name: string;
  status: "running" | "done" | "failed";
}

const STATUS_TITLES: Readonly<Record<BotReplyCardStatus, { title: string; template: string }>> = {
  running: { title: "Orvlet is working", template: "blue" },
  done: { title: "Orvlet finished", template: "green" },
  failed: { title: "Orvlet stopped with an error", template: "red" },
  cancelled: { title: "Orvlet task cancelled", template: "grey" },
};

/** Feishu rejects oversized card elements; keep the visible answer bounded. */
export const FEISHU_CARD_MAX_TEXT_CHARS = 28_000;

/**
 * The single in-place reply card (card JSON 2.0, `update_multi` so a PATCH updates it for every
 * viewer). The answer streams into the markdown element; tool calls are summarized inside a
 * collapsed panel so the conversation stays readable.
 */
export function buildFeishuReplyCard(options: {
  status: BotReplyCardStatus;
  text: string;
  tools: readonly BotToolSummary[];
}): Record<string, unknown> {
  const header = STATUS_TITLES[options.status];
  const visible =
    options.text.length > FEISHU_CARD_MAX_TEXT_CHARS
      ? `${options.text.slice(0, FEISHU_CARD_MAX_TEXT_CHARS)}\n\n(Truncated. Open Orvlet for the full answer.)`
      : options.text;
  const elements: Record<string, unknown>[] = [
    { tag: "markdown", element_id: "answer", content: visible || "Working on it." },
  ];
  if (options.tools.length > 0) {
    elements.push({
      tag: "collapsible_panel",
      element_id: "tools",
      expanded: false,
      header: { title: { tag: "plain_text", content: `Tool calls (${options.tools.length})` } },
      elements: [
        {
          tag: "markdown",
          content: options.tools.map((tool) => `- ${tool.name}: ${tool.status}`).join("\n"),
        },
      ],
    });
  }
  return {
    schema: "2.0",
    config: { update_multi: true, summary: { content: header.title } },
    header: { title: { tag: "plain_text", content: header.title }, template: header.template },
    body: { elements },
  };
}

/**
 * The separate decision card for one pending approval. High-risk approvals carry only Deny: they
 * must be approved on the Mac, exactly as remote control does.
 */
export function buildFeishuDecisionCard(options: {
  taskId: string;
  interactionId: string;
  code: string;
  question: string;
  highRisk: boolean;
}): Record<string, unknown> {
  const decision = (action: "approve" | "deny") => ({
    orvlet_decision: { taskId: options.taskId, interactionId: options.interactionId, code: options.code, action },
  });
  const buttons: Record<string, unknown>[] = [];
  if (!options.highRisk) {
    buttons.push({
      tag: "button",
      element_id: "approve",
      text: { tag: "plain_text", content: "Approve once" },
      type: "primary",
      behaviors: [{ type: "callback", value: decision("approve") }],
    });
  }
  buttons.push({
    tag: "button",
    element_id: "deny",
    text: { tag: "plain_text", content: "Deny" },
    type: "danger",
    behaviors: [{ type: "callback", value: decision("deny") }],
  });
  const note = options.highRisk ? "This is a high-risk action. Approve it on the Mac, or deny it here." : `Code ${options.code}`;
  return {
    schema: "2.0",
    config: { update_multi: true, summary: { content: "Orvlet needs a decision" } },
    header: { title: { tag: "plain_text", content: "Orvlet needs a decision" }, template: "orange" },
    body: {
      elements: [
        { tag: "markdown", content: options.question },
        { tag: "markdown", content: note },
        { tag: "column_set", columns: buttons.map((button) => ({ tag: "column", width: "auto", elements: [button] })) },
      ],
    },
  };
}

/** The card after a decision: buttons removed, the outcome stated. */
export function buildFeishuDecidedCard(options: { question: string; outcome: string }): Record<string, unknown> {
  return {
    schema: "2.0",
    config: { update_multi: true, summary: { content: "Decision recorded" } },
    header: { title: { tag: "plain_text", content: "Decision recorded" }, template: "grey" },
    body: {
      elements: [
        { tag: "markdown", content: options.question },
        { tag: "markdown", content: options.outcome },
      ],
    },
  };
}
