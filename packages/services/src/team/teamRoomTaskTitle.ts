// A bot's room session is named after the bot and the room — "rev · #shop-live" — so the owner can
// tell bot tasks apart in the sidebar (specs/bot-rooms.md, "Bot sessions"). The name is set once,
// after the session's first prompt is admitted, which is when a deferred task is first persisted.
import type { IOrvletTaskService } from "../session/orvletTaskService.js";

export function roomTaskTitle(botName: string, slug: string): string {
  return `${botName} · #${slug}`;
}

/**
 * A session named before this naming existed carries the automatic title taken from its first
 * room prompt ("You are coder, a bot in the room …"); unless the owner renamed it, it needs a name.
 */
export function isRoomPromptTitle(meta: { title?: string; titleOverridden?: boolean } | undefined, botName: string): boolean {
  return !meta?.titleOverridden && (meta?.title ?? "").startsWith(`You are ${botName}, a bot in the room`);
}

/** Renames the task when the port can; false when it cannot or the rename failed. */
export async function nameRoomTask(
  tasks: Partial<Pick<IOrvletTaskService, "renameTask">>,
  params: { taskId: string; workspacePath: string; workspaceIdentity?: string; title: string },
): Promise<boolean> {
  if (!tasks.renameTask) return false;
  try {
    await tasks.renameTask(params);
    return true;
  } catch {
    return false;
  }
}
