/**
 * Left navigation rail for Studio: Home link, project list with item counts, and inline New
 * project creation form. All items include Clean Pro focus-visible rings.
 */
import { useState } from "react";
import { FolderIcon, HomeIcon, PlusIcon } from "lucide-react";
import type { StudioProjectView, TrainingAdapterView, TrainingJob } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

export function StudioProjectRail({
  views,
  isHome,
  currentId,
  onSelectHome,
  onSelectProject,
  onCreateProject,
}: {
  views: readonly StudioProjectView<TrainingJob, TrainingAdapterView>[];
  isHome: boolean;
  currentId?: string;
  onSelectHome: () => void;
  onSelectProject: (id: string) => void;
  onCreateProject: (name: string, goal: string) => void;
}) {
  const [showNewProject, setShowNewProject] = useState(false);
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");

  return (
    <nav
      className="flex w-48 shrink-0 flex-col gap-1.5 border-r border-border bg-panel px-2.5 py-3"
      aria-label="Studio experiments"
      data-testid="studio-rail"
    >
      <button
        type="button"
        data-testid="studio-home-link"
        aria-current={isHome}
        onClick={onSelectHome}
        className={`flex h-7 items-center gap-2 rounded-lg px-2.5 text-left text-ui-base transition-colors hover:bg-surface-hover hover:text-foreground ${
          isHome ? "bg-selected font-medium text-foreground" : "text-foreground"
        }`}
      >
        <HomeIcon className={`size-4 shrink-0 ${isHome ? "text-foreground" : "text-foreground-subtle"}`} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">Overview</span>
      </button>

      <div className="mt-2 flex items-center justify-between gap-2 border-t border-border pt-2.5 pb-0.5">
        <h2 className="px-1 text-ui-sm font-medium text-foreground-subtle">Experiments</h2>
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          className="h-6 px-1.5"
          aria-expanded={showNewProject}
          data-testid="studio-new-project-toggle"
          onClick={() => setShowNewProject((open) => !open)}
        >
          <PlusIcon aria-hidden="true" />
          New
        </Button>
      </div>

      {views.map((view) => {
        const active = !isHome && view.id === currentId;
        return (
          <button
            key={view.id}
            type="button"
            data-testid="studio-project"
            data-project={view.id}
            data-imported={String(view.imported)}
            aria-current={active}
            onClick={() => onSelectProject(view.id)}
            className={`flex h-7 items-center gap-2 rounded-lg px-2.5 text-left text-ui-base transition-colors hover:bg-surface-hover hover:text-foreground ${
              active ? "bg-selected font-medium text-foreground" : "text-foreground"
            }`}
          >
            <FolderIcon className={`size-4 shrink-0 ${active ? "text-foreground" : "text-foreground-subtle"}`} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{view.name}</span>
            <span className="text-ui-xs tabular-nums text-foreground-subtlest">
              {view.jobs.length + view.adapters.length}
            </span>
          </button>
        );
      })}

      {showNewProject ? (
        <form
          className="mt-2 space-y-2 border-t border-border pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim()) return;
            onCreateProject(name.trim(), goal.trim());
            setName("");
            setGoal("");
            setShowNewProject(false);
          }}
        >
          <div className="text-ui-sm font-medium text-foreground-subtle">New experiment</div>
          <label className="block space-y-1">
            <span className="text-ui-sm font-medium text-foreground">Name</span>
            <Input value={name} placeholder="Support bot v1" onChange={(event) => setName(event.target.value)} />
          </label>
          <label className="block space-y-1">
            <span className="text-ui-sm font-medium text-foreground">Goal</span>
            <Input value={goal} placeholder="Improve tone or speed" onChange={(event) => setGoal(event.target.value)} />
          </label>
          <Button
            type="submit"
            size="sm"
            variant="default"
            className="w-full rounded-lg"
            disabled={!name.trim()}
            data-testid="studio-create-project"
          >
            <PlusIcon aria-hidden="true" />
            Create
          </Button>
        </form>
      ) : null}
    </nav>
  );
}
