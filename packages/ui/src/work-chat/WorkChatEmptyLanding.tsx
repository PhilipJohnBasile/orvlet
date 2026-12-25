import type { ReactNode } from "react";
import { CheckIcon, Code2Icon, MessagesSquareIcon, PlusIcon, RocketIcon } from "lucide-react";
import type { TeamBoardProject } from "@/agent-manager/teamBoardModel.js";
import { Button } from "@/components/ui/button.js";
import { PageShell } from "@/components/ui/page-shell.js";
import { RoomProjectSelect } from "@/work-chat/useRoomCreateForm.js";

const QUICK_START_CHANNELS = [
  {
    id: "general",
    slug: "#general",
    title: "General",
    description: "Coordinate daily tasks, share updates, and @mention any agent in this project.",
    instructions: "Shared coordination channel for this project.",
    defaultRole: "default",
    icon: MessagesSquareIcon,
  },
  {
    id: "code-review",
    slug: "#code-review",
    title: "Code review",
    description: "Discuss diffs, architecture trade-offs, and pull requests with reviewer agents.",
    instructions: "Review pull requests, spot regressions, and agree on clean fixes.",
    defaultRole: "reviewer",
    icon: Code2Icon,
  },
  {
    id: "releases",
    slug: "#releases",
    title: "Releases",
    description: "Track build checks, changelogs, and release sign-off before shipping.",
    instructions: "Coordinate release readiness, checks, and sign-off.",
    defaultRole: "planner",
    icon: RocketIcon,
  },
] as const;

export function WorkChatEmptyLanding({
  projects,
  selected,
  onSelectProject,
  alerts,
  hasChannels,
  creating,
  draftTitle,
  createForm,
  onNewChannel,
  onStartPreset,
}: {
  projects: readonly TeamBoardProject[];
  selected: TeamBoardProject | null;
  onSelectProject: (key: string) => void;
  alerts: ReactNode;
  hasChannels: boolean;
  creating: boolean;
  draftTitle?: string;
  createForm?: ReactNode;
  onNewChannel: () => void;
  onStartPreset: (title: string, instructions: string, defaultRole?: string) => void;
}) {
  return (
    <PageShell
      width="reading"
      className="gap-6"
      title={hasChannels ? "Work chat" : "Create a channel"}
      description={
        <>
          Shared channels for coordinating with agents. Mention any agent with{" "}
          <code className="rounded bg-surface px-0.5 py-0.5 font-mono text-ui-xs text-foreground">@name</code>.
        </>
      }
      actions={
        <>
          <RoomProjectSelect projects={projects} selected={selected} onSelect={onSelectProject} className="shrink-0" />
          {!hasChannels && !creating ? (
            <Button
              type="button"
              size="default"
              variant="default"
              data-testid="work-chat-new-channel"
              onClick={onNewChannel}
            >
              <PlusIcon aria-hidden="true" />
              New channel
            </Button>
          ) : null}
        </>
      }
    >
      {alerts}
      {hasChannels ? (
        <div className="space-y-1">
          <h2 className="text-ui-base font-medium text-foreground">No channel selected</h2>
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Pick a channel from the list on the left or create a new one to coordinate with your agents.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-0.5">
            <h2 className="text-ui-lg font-medium text-foreground">Quick-start channels</h2>
            <p className="text-ui-sm text-foreground-subtle">
              {creating
                ? "Pick a preset to prefill the draft below, or customize the fields directly."
                : "Start with a common channel layout, or click New channel above to customize from scratch."}
            </p>
          </div>
          <div
            role="radiogroup"
            aria-label="Quick-start channels"
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
            data-testid="work-chat-quick-start"
          >
            {QUICK_START_CHANNELS.map((preset) => {
              const Icon = preset.icon;
              const isSelected =
                creating && draftTitle?.trim().toLowerCase() === preset.title.toLowerCase();
              const titleId = `work-chat-preset-title-${preset.id}`;
              const descId = `work-chat-preset-desc-${preset.id}`;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  aria-labelledby={titleId}
                  aria-describedby={descId}
                  data-testid={`work-chat-preset-${preset.id}`}
                  onClick={() => onStartPreset(preset.title, preset.instructions, preset.defaultRole)}
                  className={
                    isSelected
                      ? "group flex h-full flex-col items-start gap-2 rounded-xl border border-brand bg-accent p-3.5 text-left transition-colors"
                      : "group flex h-full flex-col items-start gap-2 rounded-xl border border-input-border bg-card p-3.5 text-left shadow-2xs transition-colors hover:border-input-border-hover hover:bg-surface-hover dark:shadow-none"
                  }
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span
                      className={
                        isSelected
                          ? "flex size-7 shrink-0 items-center justify-center rounded-lg border border-brand/30 bg-card text-brand transition-colors dark:bg-card-selected"
                          : "flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-foreground-subtle transition-colors group-hover:text-foreground"
                      }
                    >
                      <Icon className="size-4" aria-hidden="true" />
                    </span>
                    {isSelected ? (
                      <span
                        className="flex size-4 shrink-0 items-center justify-center rounded-full bg-brand text-primary-foreground"
                        aria-hidden="true"
                      >
                        <CheckIcon className="size-2.5 stroke-[2.5]" />
                      </span>
                    ) : (
                      <span
                        className="size-4 shrink-0 rounded-full border-[1.5px] border-input-border-hover bg-input transition-colors group-hover:border-foreground-subtle"
                        aria-hidden="true"
                      />
                    )}
                  </div>
                  <div className="flex w-full flex-1 flex-col gap-1">
                    <span
                      id={titleId}
                      className="truncate text-ui-base font-semibold leading-5 text-foreground"
                    >
                      {preset.title}
                    </span>
                    <span id={descId} className="block text-ui-sm leading-5 text-foreground-subtle">
                      {preset.description.split(/(@[a-z]+)/gi).map((part, idx) =>
                        part.startsWith("@") ? (
                          <code key={idx} className="font-mono text-foreground">{part}</code>
                        ) : (
                          part
                        ),
                      )}
                    </span>
                    <span className="mt-auto pt-1 font-mono text-ui-xs text-foreground-subtlest">
                      {preset.slug}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {creating && createForm ? (
        <section
          aria-label="Channel details"
          data-testid="work-chat-create-card"
          className="space-y-3 border-t border-border pt-5"
        >
          <div className="space-y-3">
            <h2 className="text-ui-lg font-medium text-foreground">Channel details</h2>
            {createForm}
          </div>
        </section>
      ) : null}
    </PageShell>
  );
}
