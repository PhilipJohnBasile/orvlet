// herdr socket protocol subset used by Orvlet (specs/herdr-integration.md), matching herdr's own
// schema (`src/api/schema/*.rs` in github.com/herdrdev/herdr, Apache-2.0). herdr speaks newline-
// delimited JSON over a Unix socket: requests `{ id, method, params }`; responses `{ id, result }`
// where `result.type` names the variant, or `{ id, error: { code, message } }`. A subscription
// connection answers `subscription_started` and then pushes `{ event, data }` lines; when it falls
// behind it sends an `events_lost` error and closes. Unknown fields are kept (loose objects) so a
// newer herdr does not break parsing.
import { z } from "zod";

/** Longest line accepted from a herdr socket; a longer line closes the connection. */
export const HERDR_MAX_LINE_BYTES = 4 * 1024 * 1024;
export const HERDR_PANE_READ_MAX_LINES = 500;

export const herdrIdSchema = z.string().regex(/^[A-Za-z0-9:_.-]{1,64}$/u);
export const herdrAgentStatusSchema = z.enum(["working", "blocked", "done", "idle", "unknown"]);
export type HerdrAgentStatus = z.infer<typeof herdrAgentStatusSchema>;
/** States an integration may report (`pane.report_agent`); herdr derives `done` itself. */
export const herdrReportStateSchema = z.enum(["working", "blocked", "idle", "unknown"]);
export type HerdrReportState = z.infer<typeof herdrReportStateSchema>;

/** A status Orvlet does not know is shown as unknown, never guessed. */
const statusSchema = z
  .string()
  .transform((value): HerdrAgentStatus =>
    herdrAgentStatusSchema.safeParse(value).success ? (value as HerdrAgentStatus) : "unknown",
  );
const text = (max: number) => z.string().max(max);

export const herdrWorkspaceSchema = z.looseObject({
  workspace_id: herdrIdSchema,
  number: z.number().int().nonnegative().optional(),
  label: text(500),
  focused: z.boolean().optional(),
  pane_count: z.number().int().nonnegative().optional(),
  agent_status: statusSchema.optional(),
});
export const herdrTabSchema = z.looseObject({
  tab_id: herdrIdSchema,
  workspace_id: herdrIdSchema,
  label: text(500),
  focused: z.boolean().optional(),
  agent_status: statusSchema.optional(),
});
export const herdrPaneSchema = z.looseObject({
  pane_id: herdrIdSchema,
  workspace_id: herdrIdSchema,
  tab_id: herdrIdSchema,
  focused: z.boolean(),
  cwd: text(4096).optional(),
  label: text(500).optional(),
  agent: text(200).optional(),
  display_agent: text(200).optional(),
  title: text(500).optional(),
  agent_status: statusSchema,
});
export const herdrAgentSchema = z.looseObject({
  pane_id: herdrIdSchema,
  workspace_id: herdrIdSchema,
  tab_id: herdrIdSchema,
  terminal_id: text(200).optional(),
  name: text(200).optional(),
  agent: text(200).optional(),
  display_agent: text(200).optional(),
  title: text(500).optional(),
  focused: z.boolean().optional(),
  agent_status: statusSchema,
});
export type HerdrWorkspace = z.infer<typeof herdrWorkspaceSchema>;
export type HerdrTab = z.infer<typeof herdrTabSchema>;
export type HerdrPane = z.infer<typeof herdrPaneSchema>;
export type HerdrAgent = z.infer<typeof herdrAgentSchema>;

export const herdrErrorSchema = z.looseObject({ code: text(200), message: text(4000) });
export const herdrResponseSchema = z.union([
  z.looseObject({ id: z.string().min(1).max(200), error: herdrErrorSchema }),
  z.looseObject({ id: z.string().min(1).max(200), result: z.looseObject({ type: text(100) }) }),
]);
export type HerdrResponse = z.infer<typeof herdrResponseSchema>;

/** A pushed subscription line. */
export const herdrPushedEventSchema = z.looseObject({
  event: text(200),
  stream_id: herdrIdSchema.optional(),
  sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  data: z.looseObject({
    pane_id: herdrIdSchema.optional(),
    workspace_id: herdrIdSchema.optional(),
    agent_status: statusSchema.optional(),
  }),
});
export type HerdrPushedEvent = z.infer<typeof herdrPushedEventSchema>;

/** Result variants Orvlet reads, keyed by method. */
export const herdrResultSchemas = {
  ping: z.looseObject({ type: z.literal("pong"), version: text(100), protocol: z.number().int() }),
  "workspace.list": z.looseObject({ type: z.literal("workspace_list"), workspaces: z.array(herdrWorkspaceSchema) }),
  "tab.list": z.looseObject({ type: z.literal("tab_list"), tabs: z.array(herdrTabSchema) }),
  "pane.list": z.looseObject({ type: z.literal("pane_list"), panes: z.array(herdrPaneSchema) }),
  "agent.list": z.looseObject({ type: z.literal("agent_list"), agents: z.array(herdrAgentSchema) }),
  "pane.read": z.looseObject({
    type: z.literal("pane_read"),
    read: z.looseObject({ pane_id: herdrIdSchema, text: z.string(), truncated: z.boolean().optional() }),
  }),
  "agent.prompt": z.looseObject({ type: z.literal("agent_prompted"), agent: herdrAgentSchema }),
  "agent.wait": z.looseObject({ type: z.string() }),
  "pane.send_text": z.looseObject({ type: z.literal("ok") }),
  "pane.focus": z.looseObject({ type: z.string() }),
  "pane.report_agent": z.looseObject({ type: z.string() }),
  "events.subscribe": z.looseObject({ type: z.literal("subscription_started") }),
} as const;
export type HerdrMethod = keyof typeof herdrResultSchemas;
export type HerdrResult<M extends HerdrMethod> = z.infer<(typeof herdrResultSchemas)[M]>;

export const herdrReportAgentParamsSchema = z.object({
  pane_id: herdrIdSchema,
  source: z.string().min(1).max(100),
  agent: z.string().min(1).max(100),
  state: herdrReportStateSchema,
  message: z.string().max(200).optional(),
});
export type HerdrReportAgentParams = z.infer<typeof herdrReportAgentParamsSchema>;

/** One request line, newline-terminated. */
export function encodeHerdrRequest(id: string, method: HerdrMethod, params: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ id, method, params })}\n`;
}

/** herdr's configuration folder: `$XDG_CONFIG_HOME/herdr`, else `~/.config/herdr` (macOS and Linux). */
export function herdrConfigDir(env: NodeJS.ProcessEnv, home: string): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return `${xdg && xdg.startsWith("/") ? xdg : `${home}/.config`}/herdr`;
}

/** Longest text Orvlet sends to a pane at once; the confirmation shows all of it. */
export const HERDR_MAX_SEND_TEXT = 2_000;

/** Socket candidates in herdr's own resolution order. */
export function herdrSocketCandidates(input: { env: NodeJS.ProcessEnv; home: string }): string[] {
  const base = herdrConfigDir(input.env, input.home);
  const session = input.env.HERDR_SESSION?.trim();
  const candidates = [
    input.env.HERDR_SOCKET_PATH?.trim(),
    session && /^[A-Za-z0-9._-]{1,64}$/u.test(session) ? `${base}/sessions/${session}/herdr.sock` : undefined,
    `${base}/herdr.sock`,
  ];
  return [...new Set(candidates.filter((path): path is string => Boolean(path) && path!.startsWith("/")))];
}
