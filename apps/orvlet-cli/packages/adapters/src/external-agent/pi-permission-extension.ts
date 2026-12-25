// Loaded by installed Pi through the explicit -e path; permission state remains in the host.
/** Tools that only read. Everything else asks the host first. */
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

/** The permission extension Pi loads; it speaks to the host through Pi's confirm dialog. */
export const PI_PERMISSION_EXTENSION = `// Written by Orvlet. Asks the host before any tool that is not a read.
const READS = new Set(${JSON.stringify(READ_ONLY_TOOLS)});
export default function (pi) {
  pi.on("tool_call", async (event, ctx) => {
    if (READS.has(String(event.toolName))) return undefined;
    const message = JSON.stringify({ orvletPermission: true, toolName: event.toolName, input: event.input });
    const allowed = await ctx.ui.confirm("Allow " + event.toolName + "?", message);
    return allowed ? undefined : { block: true, reason: "The user denied this action." };
  });
}
`;

/** Trusted narrowing role: no approval path and no read exception. */
export const PI_TEXT_ONLY_EXTENSION = `
export default function (pi) {
  pi.registerCommand("orvlet-text-only", { description: "Enforced Orvlet text-only role", handler: async () => {} });
  pi.on("tool_call", () => ({ block: true, reason: "This participant is text-only. All tools are disabled." }));
}
`;

/** Startup acknowledgement from Pi's public get_commands response. */
export function hasPiTextOnlyExtension(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const data = (response as { data?: unknown }).data;
  if (!data || typeof data !== "object") return false;
  const commands = (data as { commands?: unknown }).commands;
  return Array.isArray(commands) && commands.some((command) => command && typeof command === "object" && command.name === "orvlet-text-only");
}
