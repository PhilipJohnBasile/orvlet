import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// TeamBoard and TeamChannel: the project's durable team board, hand-offs, mailboxes and channels
// (specs/agent-teams.md, sections 2 and 3). Flat inputs with an `action`; the handler checks the
// fields each action needs.
export const TEAM_BOARD_TOOL_NAME = "TeamBoard";
export const TEAM_CHANNEL_TOOL_NAME = "TeamChannel";

const teammateName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u, "letters, digits, '.', '_' or '-', at most 64 characters");

const shortList = z.array(z.string().max(500)).max(50);

export const TeamBoardInputSchema = z
  .object({
    action: z
      .enum(["add", "list", "get", "assign", "claim", "status", "handoff"])
      .describe("add a card, list or get cards, assign, claim, set status, or hand a card off"),
    as: teammateName
      .optional()
      .describe("Your teammate name. Defaults to `lead` for the main agent and to your agent id for a subagent"),
    card_id: z.string().max(100).optional().describe("The card (get, assign, claim, status, handoff)"),
    revision: contractInteger()
      .positive()
      .optional()
      .describe("The card's revision you last saw (assign, claim, status, handoff); a stale one is rejected"),
    title: z.string().max(200).optional().describe("Card title (add)"),
    detail: z.string().max(4000).optional().describe("Card detail (add)"),
    parent_id: z.string().max(100).optional().describe("The card this one is a sub-goal of (add)"),
    depends_on: z
      .array(z.string().max(100))
      .max(50)
      .optional()
      .describe("Cards that must be done before this one can be claimed (add)"),
    assignee: teammateName.nullable().optional().describe("Teammate the card is for (add, assign); null unassigns"),
    status: z
      .enum(["todo", "in_progress", "blocked", "done"])
      .optional()
      .describe("New status (status); a filter (list)"),
    to: teammateName.optional().describe("Teammate or agent id that takes over the card (handoff)"),
    summary: z.string().max(4000).optional().describe("What the next teammate needs to know (handoff)"),
    done: shortList.optional().describe("What is finished (handoff)"),
    remaining: shortList.optional().describe("What is left (handoff)"),
    files: shortList.optional().describe("Files involved (handoff)"),
    notes: z.string().max(4000).optional().describe("Anything else (handoff)"),
  })
  .strict();

export type TeamBoardInput = z.infer<typeof TeamBoardInputSchema>;
export const TeamBoardInputJsonSchema = lazyToolJsonSchema(TeamBoardInputSchema);

const teamHandoffSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    summary: z.string(),
    done: z.array(z.string()),
    remaining: z.array(z.string()),
    files: z.array(z.string()),
    notes: z.string().optional(),
    at: z.number(),
  })
  .strict();

export const TeamCardOutputSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    detail: z.string(),
    status: z.enum(["todo", "in_progress", "blocked", "done"]),
    assignee: z.string().optional(),
    createdBy: z.string(),
    createdAt: z.number(),
    updatedAt: z.number(),
    revision: z.number(),
    handoffs: z.array(teamHandoffSchema),
    parentId: z.string().optional(),
    dependsOn: z.array(z.string()),
  })
  .strict();

export const TeamBoardOutputSchema = z
  .object({
    ok: z.boolean(),
    action: z.string(),
    as: z.string(),
    card: TeamCardOutputSchema.optional(),
    cards: z.array(TeamCardOutputSchema).optional(),
    rejected: z.object({ reason: z.string(), message: z.string() }).strict().optional(),
    /** A hand-off to a running or resumable agent of this task was also sent to it. */
    delivered: z.string().optional(),
  })
  .strict();

export type TeamBoardOutput = z.infer<typeof TeamBoardOutputSchema>;
export const TeamBoardOutputJsonSchema = lazyToolJsonSchema(TeamBoardOutputSchema);

export const TeamChannelInputSchema = z
  .object({
    action: z.enum(["publish", "subscribe", "read"]).describe("publish a message, subscribe, or read unread messages"),
    channel: z
      .string()
      .regex(/^[#@][A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u, "#topic or @teammate")
      .describe("`#topic` for a shared channel, `@name` for a teammate's mailbox"),
    body: z.string().max(8192).optional().describe("Message text (publish)"),
    as: teammateName
      .optional()
      .describe("Your teammate name. Defaults to `lead` for the main agent and to your agent id for a subagent"),
    limit: contractInteger().min(1).max(50).optional().describe("Most messages to read (read, default 50)"),
  })
  .strict();

export type TeamChannelInput = z.infer<typeof TeamChannelInputSchema>;
export const TeamChannelInputJsonSchema = lazyToolJsonSchema(TeamChannelInputSchema);

export const TeamChannelOutputSchema = z
  .object({
    ok: z.boolean(),
    action: z.string(),
    channel: z.string(),
    as: z.string(),
    messageId: z.string().optional(),
    messages: z
      .array(z.object({ id: z.string(), from: z.string(), body: z.string(), at: z.number(), seq: z.number() }).strict())
      .optional(),
    remaining: z.number().optional(),
    /** Why the read position was not saved (for example a full board); the messages are still returned. */
    note: z.string().optional(),
    rejected: z.object({ reason: z.string(), message: z.string() }).strict().optional(),
  })
  .strict();

export type TeamChannelOutput = z.infer<typeof TeamChannelOutputSchema>;
export const TeamChannelOutputJsonSchema = lazyToolJsonSchema(TeamChannelOutputSchema);

// TeamDispatch: queue-driven worker scaling (specs/agent-teams.md, "Dispatch"). Starts one
// background worker per ready card, up to a cap of team workers running at once.
export const TEAM_DISPATCH_TOOL_NAME = "TeamDispatch";
/** Hard ceiling of team workers running at once in one task, whatever `max_workers` asks. */
export const TEAM_DISPATCH_HARD_CAP = 6;
export const TEAM_DISPATCH_DEFAULT_CAP = 3;

export const TeamDispatchInputSchema = z
  .object({
    max_workers: contractInteger()
      .min(1)
      .max(1000)
      .optional()
      .describe(`Most team workers running at once, counting ones already running (default ${TEAM_DISPATCH_DEFAULT_CAP}; values above ${TEAM_DISPATCH_HARD_CAP} are treated as ${TEAM_DISPATCH_HARD_CAP})`),
    subagent_type: z.string().max(100).optional().describe("Agent profile of the workers (default general-purpose)"),
    instructions: z.string().max(4000).optional().describe("Extra instructions every worker gets"),
    auto_continue: z
      .boolean()
      .optional()
      .describe(
        "Keep the queue moving without you (default true): when a worker finishes, the next ready card gets a worker at once, and every 30 seconds a worker that stopped before finishing its card is resumed. Set false to dispatch only when you call again.",
      ),
    /**
     * Set by TeamDispatch itself from the task's own election before the approval (a value the
     * model writes is discarded); shown in the approval prompt (specs/agent-teams.md, "Election").
     */
    elected_executor: z
      .object({ provider: z.string().max(200), model: z.string().max(400), notice: z.string().max(500) })
      .strict()
      .optional()
      .describe("Filled in by Orvlet; do not set"),
  })
  .strict();

export type TeamDispatchInput = z.infer<typeof TeamDispatchInputSchema>;
export const TeamDispatchInputJsonSchema = lazyToolJsonSchema(TeamDispatchInputSchema);

export const TeamDispatchOutputSchema = z
  .object({
    cap: contractInteger(),
    running_before: contractInteger(),
    dispatched: z.array(
      z.object({ card_id: z.string(), title: z.string(), worker: z.string(), agent_id: z.string() }).strict(),
    ),
    /** Ready cards left in the queue because the cap was reached. */
    waiting: contractInteger(),
    skipped: z.array(z.object({ card_id: z.string(), reason: z.string() }).strict()),
    /** Set when the board refused further writes (board_full, board_busy); `dispatched` lists what started before. */
    stopped: z.string().optional(),
    /** The elected executor model the workers run on (specs/agent-teams.md, "Election"), or why not. */
    model: z.string().optional(),
    model_note: z.string().optional(),
  })
  .strict();

export type TeamDispatchOutput = z.infer<typeof TeamDispatchOutputSchema>;
export const TeamDispatchOutputJsonSchema = lazyToolJsonSchema(TeamDispatchOutputSchema);

// TeamElect: measures candidate models and elects the coordinator and the executors
// (specs/agent-teams.md, "Election"). Asks before it runs: every candidate receives one request.
export const TEAM_ELECT_TOOL_NAME = "TeamElect";

export const TeamElectInputSchema = z
  .object({
    candidates: z
      .array(z.string().min(3).max(600))
      .min(2)
      .max(6)
      .describe("2 to 6 models as provider/model, exactly as ListModels prints them"),
  })
  .strict();
export type TeamElectInput = z.infer<typeof TeamElectInputSchema>;
export const TeamElectInputJsonSchema = lazyToolJsonSchema(TeamElectInputSchema);

const teamElectModel = z.object({ providerId: z.string(), modelId: z.string() }).strict();
export const TeamElectOutputSchema = z
  .object({
    coordinator: z.string().optional(),
    executors: z.array(z.string()),
    measurements: z.array(
      z
        .object({
          model: z.string(),
          total_ms: contractInteger().optional(),
          tool_call_ok: z.boolean(),
          context_window: contractInteger().optional(),
          reasoning: z.boolean(),
          error: z.string().optional(),
        })
        .strict(),
    ),
    unavailable: z.array(z.string()),
    summary: z.string(),
    /** Set when the coordinator differs from the task's model: only the user switches it. */
    advice: z.string().optional(),
    /** Set when the board refused the event (board_full, board_busy); the election was measured but not saved. */
    stopped: z.string().optional(),
  })
  .strict();
export type TeamElectOutput = z.infer<typeof TeamElectOutputSchema>;
export const TeamElectOutputJsonSchema = lazyToolJsonSchema(TeamElectOutputSchema);

/** One candidate's probe result, as the runtime measured it. */
export interface TeamElectionProbeResult {
  model: z.infer<typeof teamElectModel>;
  totalMs?: number;
  toolCallOk: boolean;
  contextWindow?: number;
  reasoning: boolean;
  error?: string;
}

/** Runtime seam behind TeamElect: resolves and probes candidates. Never throws for a failed probe. */
export interface TeamElectionProbePort {
  /** Whether this task can build the model (configured and enabled). */
  isAvailable(model: { providerId: string; modelId: string }): boolean;
  /** The full selection (with its default reasoning level) a subagent can run on, or undefined. */
  resolveSelection(model: { providerId: string; modelId: string }): import("../model/index.js").ModelSelection | undefined;
  probe(model: { providerId: string; modelId: string }, abortSignal: AbortSignal): Promise<TeamElectionProbeResult>;
  /** The task's own model, to tell the lead whether the coordinator differs. */
  currentModel(): { providerId: string; modelId: string } | undefined;
}
