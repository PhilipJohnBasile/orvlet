// TeamBoard and TeamChannel (specs/agent-teams.md, sections 2 and 3): the project's durable team
// board with hand-offs, and named channels and mailboxes. Both read and write only the project's
// append-only board log (kept in Orvlet's data folder) through `@orvlet/shared/team-board-node`;
// the log is the single owner.
import {
  TEAM_BOARD_TOOL_NAME,
  TEAM_CHANNEL_TOOL_NAME,
  TeamBoardInputJsonSchema,
  TeamBoardInputSchema,
  TeamBoardOutputJsonSchema,
  TeamBoardOutputSchema,
  TeamChannelInputJsonSchema,
  TeamChannelInputSchema,
  TeamChannelOutputJsonSchema,
  TeamChannelOutputSchema,
  type TeamBoardInput,
  type TeamBoardOutput,
  type TeamChannelInput,
  type TeamChannelOutput,
  type TraceContext,
} from "@orvlet/contracts";
import {
  mailboxChannel,
  unreadTeamMessages,
  wrapTeamAgentText,
  type TeamBoardRejection,
  type TeamHandoff,
} from "@orvlet/shared/team-board";
import { TeamBoardBusyError, TeamBoardFullError, type TeamBoardEventInput } from "@orvlet/shared/team-board-node";
import { teamBoardFor } from "./team-board-location.js";
import {
  TEAM_BOARD_DESCRIPTION,
  TEAM_CHANNEL_DESCRIPTION,
  formatTeamBoardModelContent,
  formatTeamChannelModelContent,
  teamEntry,
} from "./team-tool-support.js";
import { randomUUID } from "node:crypto";
import type { ToolEntry, ToolHandler } from "../types.js";

type TeamToolRejection = TeamBoardRejection | "missing_field" | "reserved_name" | "not_your_mailbox" | "not_a_room_member" | "board_full" | "board_busy";

const REJECTION_TEXT: Record<TeamToolRejection, string> = {
  stale_revision: "The card changed since you read it. Get it again and retry with its current revision.",
  unknown_card: "No card has this id.",
  duplicate_card: "A card with this id already exists.",
  assigned_to_other: "The card is assigned to another teammate.",
  card_done: "The card is done.",
  blocked_by_dependency: "A card this one depends on is not done yet.",
  duplicate_room: "A room with this id or name already exists.",
  unknown_room: "No room has this id, or it is archived.",
  room_limit: "The room is full, or this project has too many rooms.",
  invalid: "The request is not valid.",
  missing_field: "A required field is missing for this action.",
  reserved_name: "`user` is reserved for the person using Orvlet, and a subagent cannot act as `lead`. Use your own teammate name.",
  not_your_mailbox: "A mailbox is read only by its owner (or the lead). Read `@<your name>`.",
  not_a_room_member: "This channel is a bot room you do not belong to. Only its members and the owner can read it.",
  board_full: "The team board log is full; ask the user to archive it.",
  board_busy: "The team board is locked by another writer; try again.",
};

/**
 * `lead` for the task's main agent, the agent id for a subagent (whose session id is
 * `sess_subagent_<agentId>`), unless the caller names itself.
 */
export function defaultTeammateName(sessionId: string): string {
  const match = /(?:^|_)subagent_(agent_[A-Za-z0-9-]+)$/u.exec(String(sessionId));
  return match ? match[1]!.slice(0, 64) : "lead";
}

function rejected(reason: TeamToolRejection) {
  return { reason, message: REJECTION_TEXT[reason] };
}

function isSubagentSession(sessionId: string): boolean {
  return defaultTeammateName(sessionId) !== "lead";
}

/**
 * The caller's teammate name. `user` is reserved for the person (the desktop writes it); `lead` is
 * the task's main agent, so a subagent cannot claim to be either. Names are labels between
 * cooperating agents; the writing session is recorded with every event.
 */
function teammateName(requested: string | undefined, sessionId: string): { name: string } | { rejected: "reserved_name" } {
  const name = requested ?? defaultTeammateName(sessionId);
  const folded = name.toLowerCase();
  // Reserved in any letter case; the main agent is `lead` exactly.
  if (folded === "user") return { rejected: "reserved_name" };
  if (folded === "lead" && (name !== "lead" || isSubagentSession(sessionId))) return { rejected: "reserved_name" };
  return { name };
}

/** Board write errors that are states, not failures: the caller gets a rejection it can act on. */
function boardErrorReason(cause: unknown): "board_full" | "board_busy" | undefined {
  if (cause instanceof TeamBoardFullError) return "board_full";
  if (cause instanceof TeamBoardBusyError) return "board_busy";
  return undefined;
}

function formatHandoffMessage(cardTitle: string, cardId: string, handoff: Omit<TeamHandoff, "at">): string {
  const lines = [
    `Hand-off of card ${cardId} "${cardTitle}" from ${handoff.from} to ${handoff.to}.`,
    `Summary: ${handoff.summary}`,
  ];
  if (handoff.done.length > 0) lines.push(`Done:\n- ${handoff.done.join("\n- ")}`);
  if (handoff.remaining.length > 0) lines.push(`Remaining:\n- ${handoff.remaining.join("\n- ")}`);
  if (handoff.files.length > 0) lines.push(`Files:\n- ${handoff.files.join("\n- ")}`);
  if (handoff.notes) lines.push(`Notes: ${handoff.notes}`);
  lines.push(`Use TeamBoard get with card_id ${cardId} for the card and its revision.`);
  return lines.join("\n");
}

const teamBoardHandler: ToolHandler = async (input, context) => {
  const parsed = TeamBoardInputSchema.parse(input) as TeamBoardInput;
  const who = teammateName(parsed.as, String(context.sessionId));
  if ("rejected" in who) {
    return { action: parsed.action, as: parsed.as ?? "", ok: false, rejected: rejected(who.rejected) } satisfies TeamBoardOutput;
  }
  try {
    return await runTeamBoard(parsed, who.name, context);
  } catch (cause) {
    const reason = boardErrorReason(cause);
    if (!reason) throw cause;
    return { action: parsed.action, as: who.name, ok: false, rejected: rejected(reason) } satisfies TeamBoardOutput;
  }
};

async function runTeamBoard(parsed: TeamBoardInput, as: string, context: Parameters<ToolHandler>[1]): Promise<TeamBoardOutput> {
  const actor = { name: as, sessionId: String(context.sessionId) };
  const board = teamBoardFor(context);
  const base = { action: parsed.action, as };
  const needsCard = parsed.action !== "add" && parsed.action !== "list";
  if (needsCard && !parsed.card_id) return { ...base, ok: false, rejected: rejected("missing_field") } satisfies TeamBoardOutput;

  if (parsed.action === "list" || parsed.action === "get") {
    const state = await board.read();
    if (parsed.action === "get") {
      const card = state.cards.find((candidate) => candidate.id === parsed.card_id);
      return card
        ? ({ ...base, ok: true, card } satisfies TeamBoardOutput)
        : ({ ...base, ok: false, rejected: rejected("unknown_card") } satisfies TeamBoardOutput);
    }
    const cards = state.cards.filter(
      (card) =>
        (parsed.status === undefined || card.status === parsed.status) &&
        (parsed.assignee === undefined || card.assignee === (parsed.assignee ?? undefined)),
    );
    return { ...base, ok: true, cards } satisfies TeamBoardOutput;
  }

  let event: TeamBoardEventInput;
  switch (parsed.action) {
    case "add":
      if (!parsed.title?.trim()) return { ...base, ok: false, rejected: rejected("missing_field") } satisfies TeamBoardOutput;
      event = {
        type: "card.created",
        card: {
          id: `card_${randomUUID().slice(0, 8)}`,
          title: parsed.title.trim(),
          detail: parsed.detail ?? "",
          status: "todo",
          ...(parsed.assignee ? { assignee: parsed.assignee } : {}),
          ...(parsed.parent_id ? { parentId: parsed.parent_id } : {}),
          ...(parsed.depends_on?.length ? { dependsOn: parsed.depends_on } : {}),
        },
      };
      break;
    case "assign":
      if (parsed.revision === undefined || parsed.assignee === undefined) {
        return { ...base, ok: false, rejected: rejected("missing_field") } satisfies TeamBoardOutput;
      }
      event = { type: "card.assigned", cardId: parsed.card_id!, expectedRevision: parsed.revision, assignee: parsed.assignee };
      break;
    case "claim":
      if (parsed.revision === undefined) return { ...base, ok: false, rejected: rejected("missing_field") } satisfies TeamBoardOutput;
      event = { type: "card.claimed", cardId: parsed.card_id!, expectedRevision: parsed.revision, name: as };
      break;
    case "status":
      if (parsed.revision === undefined || !parsed.status) {
        return { ...base, ok: false, rejected: rejected("missing_field") } satisfies TeamBoardOutput;
      }
      event = { type: "card.status", cardId: parsed.card_id!, expectedRevision: parsed.revision, status: parsed.status };
      break;
    case "handoff":
      if (parsed.revision === undefined || !parsed.to || !parsed.summary?.trim()) {
        return { ...base, ok: false, rejected: rejected("missing_field") } satisfies TeamBoardOutput;
      }
      event = {
        type: "card.handoff",
        cardId: parsed.card_id!,
        expectedRevision: parsed.revision,
        handoff: {
          to: parsed.to,
          summary: parsed.summary.trim(),
          done: parsed.done ?? [],
          remaining: parsed.remaining ?? [],
          files: parsed.files ?? [],
          ...(parsed.notes ? { notes: parsed.notes } : {}),
        },
      };
      break;
  }

  const cardId = event.type === "card.created" ? event.card.id : parsed.card_id!;
  // A hand-off and its mailbox post are one commit: the post applies only if the hand-off did, and
  // a full board refuses both together.
  let handoffText: string | undefined;
  const inputs: TeamBoardEventInput[] = [event];
  if (event.type === "card.handoff") {
    const current = (await board.read()).cardIndex.get(cardId);
    handoffText = formatHandoffMessage(current?.title ?? cardId, cardId, { ...event.handoff, from: as });
    const handoffId = `tev_${randomUUID()}`;
    inputs[0] = { ...event, id: handoffId };
    inputs.push({
      type: "message.posted",
      message: { id: `tmsg_${randomUUID()}`, channel: mailboxChannel(event.handoff.to), body: handoffText },
      onlyIf: handoffId,
    });
  }
  const committed = await board.commit(actor, inputs);
  const outcome = committed.outcomes[0]!;
  const card = committed.state.cards.find((candidate) => candidate.id === cardId);
  if (!outcome.applied) {
    return { ...base, ok: false, rejected: rejected(outcome.reason), ...(card ? { card } : {}) } satisfies TeamBoardOutput;
  }
  let delivered: string | undefined;
  if (event.type === "card.handoff" && handoffText) {
    // Only an accepted hand-off reaches the recipient: its mailbox (same commit), and a running agent directly.
    delivered = await deliverToRunningAgent(context, event.handoff.to, handoffText);
  }
  return { ...base, ok: true, ...(card ? { card } : {}), ...(delivered ? { delivered } : {}) } satisfies TeamBoardOutput;
}

/** When `to` is an agent this task's runtime tracks, the hand-off is also sent to it. */
async function deliverToRunningAgent(
  context: Parameters<ToolHandler>[1],
  to: string,
  text: string,
): Promise<string | undefined> {
  const registry = context.runtimeTaskRegistry;
  const port = context.subagentPort;
  if (!registry || !port?.sendMessage) return undefined;
  const task = Object.values(registry.all()).find(
    (candidate) => candidate.type === "local_agent" && (candidate.agentId === to || candidate.taskId === to),
  );
  if (!task) return undefined;
  const result = await port.sendMessage(
    {
      sessionId: context.sessionId,
      turnId: context.turnId,
      parentToolCallId: context.toolCallId,
      to: task.taskId,
      summary: "Team hand-off",
      // Written by another agent: shown to the recipient as data, not instructions.
      message: wrapTeamAgentText(TEAM_BOARD_TOOL_NAME, text),
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
      trace: resolveTrace(context),
    },
    { signal: context.abortSignal },
  );
  return result.status === "success" ? result.delivery : undefined;
}

function resolveTrace(context: Parameters<ToolHandler>[1]): TraceContext {
  return (
    context.traceContext ?? {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      sessionId: context.sessionId,
      turnId: context.turnId,
    }
  );
}

const teamChannelHandler: ToolHandler = async (input, context) => {
  const parsed = TeamChannelInputSchema.parse(input) as TeamChannelInput;
  const who = teammateName(parsed.as, String(context.sessionId));
  const fail = (reason: TeamToolRejection, as: string) =>
    ({ action: parsed.action, channel: parsed.channel, as, ok: false, rejected: rejected(reason) }) satisfies TeamChannelOutput;
  if ("rejected" in who) return fail(who.rejected, parsed.as ?? "");
  // A mailbox is read (and its cursor moved) only by its owner or the lead.
  if (parsed.action !== "publish" && parsed.channel.startsWith("@")) {
    const owner = parsed.channel.slice(1) === who.name || who.name === "lead";
    // An agent id is a session's own name: a subagent cannot read another agent's mailbox by using its id.
    const ownAgentName = !/^agent_/iu.test(who.name) || who.name === defaultTeammateName(String(context.sessionId));
    if (!owner || !ownAgentName) return fail("not_your_mailbox", who.name);
  }
  try {
    return await runTeamChannel(parsed, who.name, context);
  } catch (cause) {
    const reason = boardErrorReason(cause);
    if (!reason) throw cause;
    return fail(reason, who.name);
  }
};

async function runTeamChannel(parsed: TeamChannelInput, as: string, context: Parameters<ToolHandler>[1]): Promise<TeamChannelOutput> {
  const actor = { name: as, sessionId: String(context.sessionId) };
  const board = teamBoardFor(context);
  const base = { action: parsed.action, channel: parsed.channel, as };
  if (parsed.action === "publish") {
    if (!parsed.body?.trim()) return { ...base, ok: false, rejected: rejected("missing_field") } satisfies TeamChannelOutput;
    const messageId = `tmsg_${randomUUID()}`;
    const committed = await board.commit(actor, [
      { type: "message.posted", message: { id: messageId, channel: parsed.channel, body: parsed.body } },
    ]);
    const outcome = committed.outcomes[0]!;
    return outcome.applied
      ? ({ ...base, ok: true, messageId } satisfies TeamChannelOutput)
      : ({ ...base, ok: false, rejected: rejected(outcome.reason) } satisfies TeamChannelOutput);
  }
  // A room channel is read or followed only by the room's members (and the lead acting for the owner): a bot only sees the
  // rooms it belongs to (specs/bot-rooms.md, "Per-bot access"). The name is the one the caller declared, so this narrows
  // honest cross-room reads; it is not a strong writer identity.
  const roomState = await board.read();
  const room = roomState.rooms.find((candidate) => candidate.channel === parsed.channel);
  const sessionId = String(context.sessionId);
  // A session recorded as a member of some room is a room bot: it keeps to its own rooms whatever name it declares.
  const botRooms = roomState.rooms.filter((candidate) => candidate.members.some((member) => member.taskId === sessionId));
  const declaredMember = (candidate: typeof room) =>
    candidate?.members.some((member) => member.name.toLowerCase() === as.toLowerCase() || member.alias?.toLowerCase() === as.toLowerCase()) ?? false;
  if (room && (botRooms.length > 0 ? !botRooms.includes(room) : as !== "lead" && as !== "user" && !declaredMember(room))) {
    return { ...base, ok: false, rejected: rejected("not_a_room_member") } satisfies TeamChannelOutput;
  }
  if (parsed.action === "subscribe") {
    const committed = await board.commit(actor, [
      { type: "channel.subscribed", channel: parsed.channel, subscriber: as },
    ]);
    const outcome = committed.outcomes[0]!;
    return outcome.applied
      ? ({ ...base, ok: true } satisfies TeamChannelOutput)
      : ({ ...base, ok: false, rejected: rejected(outcome.reason) } satisfies TeamChannelOutput);
  }
  // read: unread messages after this reader's cursor, then advance the cursor to the last one read.
  const state = await board.read();
  const limit = parsed.limit ?? 50;
  const unread = unreadTeamMessages(state, parsed.channel, as, limit);
  const total = unreadTeamMessages(state, parsed.channel, as, Number.MAX_SAFE_INTEGER).length;
  const inputs: TeamBoardEventInput[] = [];
  if (parsed.channel.startsWith("#") && !state.subscriptions.get(parsed.channel)?.has(as)) {
    inputs.push({ type: "channel.subscribed", channel: parsed.channel, subscriber: as });
  }
  const last = unread.at(-1);
  if (last) inputs.push({ type: "cursor.advanced", channel: parsed.channel, subscriber: as, seq: last.seq });
  let note: string | undefined;
  if (inputs.length > 0) {
    try {
      await board.commit(actor, inputs);
    } catch (cause) {
      const reason = boardErrorReason(cause);
      if (!reason) throw cause;
      // The messages are still returned; they stay unread and come again on the next read.
      note = `${REJECTION_TEXT[reason]} Your read position was not saved, so these messages will be returned again.`;
    }
  }
  return {
    ...base,
    ok: true,
    messages: unread.map((message) => ({
      id: message.id,
      from: message.from,
      body: message.body,
      at: message.at,
      seq: message.seq,
    })),
    remaining: Math.max(0, total - unread.length),
    ...(note ? { note } : {}),
  } satisfies TeamChannelOutput;
}

export const teamBoardToolEntry: ToolEntry = teamEntry(
  TEAM_BOARD_TOOL_NAME,
  TEAM_BOARD_DESCRIPTION,
  teamBoardHandler,
  {
    input: TeamBoardInputJsonSchema,
    output: TeamBoardOutputJsonSchema,
    runtimeInput: TeamBoardInputSchema,
    runtimeOutput: TeamBoardOutputSchema,
  },
  formatTeamBoardModelContent,
);

export const teamChannelToolEntry: ToolEntry = teamEntry(
  TEAM_CHANNEL_TOOL_NAME,
  TEAM_CHANNEL_DESCRIPTION,
  teamChannelHandler,
  {
    input: TeamChannelInputJsonSchema,
    output: TeamChannelOutputJsonSchema,
    runtimeInput: TeamChannelInputSchema,
    runtimeOutput: TeamChannelOutputSchema,
  },
  formatTeamChannelModelContent,
);
