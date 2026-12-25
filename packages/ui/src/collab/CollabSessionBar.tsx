// The `/collab` command and the sharing bar of a shared task (specs/collab.md, "Starting and
// ending" and "Host interface").
import { useMemo } from "react";
import { Users } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { CollabInboxPanel } from "@/collab/CollabInboxPanel.js";
import { resolveCollabInboxService } from "@/collab/collabInboxService.js";
import { unseenCollabFeedCount, unseenCollabHostMentions, useCollabStore, type CollabTaskScope } from "@/collab/collabStore.js";

export interface CollabCommandInput {
  sessionId: string | null;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  temporary: boolean;
  cliSlashCommandNames: ReadonlySet<string>;
}

function scopeOf(input: CollabCommandInput & { sessionId: string }): CollabTaskScope {
  return {
    taskId: input.sessionId,
    workspacePath: input.workspacePath,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
    ...(input.remoteSessionId ? { remoteSessionId: input.remoteSessionId } : {}),
  };
}

/** `/collab` as a desktop app command; a CLI or custom command of the same name wins. */
export function useCollabCommand(input: CollabCommandInput): AppSlashCommand[] {
  const platform = useOptionalPlatform();
  const { sessionId, title, workspacePath, workspaceIdentity, remoteSessionId, temporary, cliSlashCommandNames } = input;
  return useMemo(() => {
    if (!sessionId || temporary || !platform?.startCollab || cliSlashCommandNames.has("collab")) return [];
    const scope = scopeOf({
      sessionId,
      title,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      remoteSessionId: remoteSessionId ?? null,
      temporary,
      cliSlashCommandNames,
    });
    return [
      {
        value: "collab",
        description: "Share this task live with up to four people on your network",
        keywords: ["collab", "share", "live", "pair", "guest", "watch"],
        run: () => useCollabStore.getState().openDialog({ scope, title }),
      },
    ];
  }, [cliSlashCommandNames, platform, remoteSessionId, sessionId, temporary, title, workspaceIdentity, workspacePath]);
}

export function CollabSessionBar({ input }: { input: CollabCommandInput }) {
  const platform = useOptionalPlatform();
  const state = useCollabStore((store) => store.state);
  const seen = useCollabStore((store) => store.seenFeed);
  const services = useWorkspaceServices(input.workspacePath, input.remoteSessionId, input.workspaceIdentity);
  const inboxService = resolveCollabInboxService(services);
  const session = state?.session;
  if (!session || !session.ownedHere || !input.sessionId || session.taskId !== input.sessionId) return null;
  const unseen = unseenCollabFeedCount(state, seen);
  const mentions = unseenCollabHostMentions(state, seen);
  const promptGuests = session.guests.filter((guest) => guest.allowPrompts).length;
  const target = { ...input, sessionId: input.sessionId };
  const stop = () => {
    void platform
      ?.stopCollab?.()
      .then((next) => useCollabStore.getState().setState(next))
      .catch((error: unknown) => {
        logger.warn("[collab] stop failed", { error: String(error) });
        toast("Sharing could not be stopped.", { variant: "warning" });
      });
  };
  return (
    <>
      <div
        className="mx-auto mb-2 flex w-full max-w-[var(--conversation-max-width,960px)] items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5"
        data-testid="collab-bar"
        role="status"
      >
        <Users className="size-4 shrink-0 text-foreground-subtle" />
        <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground">
          {session.guests.length > 0
            ? `Shared with ${session.guests.map((guest) => guest.name).join(", ")}`
            : "Waiting for a guest to join"}
          {promptGuests > 0 ? ` · ${promptGuests === 1 ? "1 guest" : `${promptGuests} guests`} can send prompts` : ""}
          {unseen > 0 ? ` · ${unseen} new` : ""}
          {mentions > 0 ? ` · ${mentions} ${mentions === 1 ? "mention" : "mentions"} of you` : ""}
        </span>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => useCollabStore.getState().openDialog({ scope: scopeOf(target), title: input.title })}
        >
          Open
        </Button>
        <Button variant="ghost" size="sm" onClick={stop}>
          Stop sharing
        </Button>
      </div>
      <CollabInboxPanel
        sessionId={session.sessionId}
        scope={scopeOf(target)}
        service={inboxService}
      />
    </>
  );
}
