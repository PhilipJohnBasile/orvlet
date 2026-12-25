// Reopens an open ACP session's app on the same stored session (specs/client-protocol-extensions.md,
// row 1939): the plugin-derived resources (commands, agents, skills, hooks, MCP servers) are built when
// an app is created, so a plugin reload closes the app between prompts and creates it again with the
// extra plugin folders. History, mode and the client's MCP servers are kept.
import { AcpError, AcpErrorCode } from "../protocol.js";
import type { AcpSession } from "../session.js";

export async function reopenSession(input: {
  session: AcpSession;
  extraPluginDirs: readonly string[];
  /** Opens of one stored session run one after another; the agent's map of the pending ones. */
  pending: Map<string, Promise<unknown>>;
  close(session: AcpSession): Promise<void>;
  start(extraPluginDirs: readonly string[]): Promise<AcpSession>;
  allowClientFullAccess(): Promise<boolean>;
}): Promise<AcpSession> {
  const { session } = input;
  if (session.isPrompting)
    throw new AcpError(AcpErrorCode.InvalidRequest, "A prompt is running in this session; reload plugins between prompts.");
  const previousMode = session.currentModeId();
  const previous = input.pending.get(session.id) ?? Promise.resolve();
  const reopening = previous.catch(() => undefined).then(async () => {
    await input.close(session);
    const next = await input.start(input.extraPluginDirs);
    if (previousMode !== "build") await next.setMode(previousMode, await input.allowClientFullAccess()).catch(() => undefined);
    return next;
  });
  input.pending.set(session.id, reopening);
  try {
    return await reopening;
  } finally {
    if (input.pending.get(session.id) === reopening) input.pending.delete(session.id);
  }
}
