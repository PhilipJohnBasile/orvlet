// Rooms (specs/model-rooms.md): the Rooms view — the project's and global rooms with search, New
// room, and the open room. The Local Host owns every room; this view owns only its selection.
import { useEffect, useMemo, useState } from "react";
import {
  ChevronRightIcon,
  Code2Icon,
  HelpCircleIcon,
  LightbulbIcon,
  MessageCircleIcon,
  PlusIcon,
  ScaleIcon,
  SearchIcon,
  UsersIcon,
} from "lucide-react";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { ROOM_PRESETS, type RoomConfig, type RoomPresetId, type RoomScope, type RoomSnapshot } from "@orvlet/shared/model-rooms";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { PageShell } from "@/components/ui/page-shell.js";
import { toast } from "@/components/ui/toast.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { RoomDetail } from "@/rooms/RoomDetail.js";
import { RoomSetupDialog } from "@/rooms/RoomSetupDialog.js";
import { TURN_MODE_LABELS, roomStatusLabel } from "@/rooms/roomsModel.js";
import { useRoom, useRoomList } from "@/rooms/useRooms.js";
import { addNewRoomListener, consumeNewRoomRequest, consumeOpenRoomRequest } from "@/rooms/roomsEvents.js";

const LANDING_PRESETS: readonly RoomPresetId[] = [
  "live",
  "debate",
  "brainstorm",
  "code-review",
  "interview",
  "socratic",
];

const PRESET_ICONS: Partial<Record<RoomPresetId, typeof MessageCircleIcon>> = {
  live: MessageCircleIcon,
  debate: ScaleIcon,
  brainstorm: LightbulbIcon,
  "code-review": Code2Icon,
  interview: UsersIcon,
  socratic: HelpCircleIcon,
};

export interface RoomsViewProps {
  workspacePath: string;
  workspaceIdentity?: string;
  onOpenModels?: () => void;
  onContinueAsTask: (prompt: string, target: { workspacePath: string; workspaceIdentity?: string } | null) => void;
}

export function RoomsView({ workspacePath, workspaceIdentity, onOpenModels, onContinueAsTask }: RoomsViewProps) {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.roomService ?? null;
  const modelRead = useModelSelectionServiceView(services?.modelSelectionService ?? null);
  const view = modelRead.state.status === "ready" ? modelRead.state.view : null;
  const hasModels = (view?.providers.some((provider) => provider.models.length > 0) ?? false);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [setup, setSetup] = useState<{ mode: "create"; preset?: RoomPresetId } | { mode: "edit"; room: RoomSnapshot } | null>(null);
  const workspace = useMemo(() => ({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }), [workspaceIdentity, workspacePath]);
  const { rooms, loading } = useRoomList(service, workspace, query);
  const { room, streaming, missing } = useRoom(service, selectedId);
  const identity = workspaceIdentity?.trim();
  const remote = Boolean(identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)));
  const projectScope: Extract<RoomScope, { kind: "project" }> | null = remote
    ? null
    : { kind: "project", workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) };

  // New room from the New task menu, the View menu or the command palette; open-a-room from
  // the Agent Office (specs/agent-office.md) selects that room instead of the newest one.
  useEffect(() => {
    const apply = () => {
      const preset = consumeNewRoomRequest();
      if (preset) setSetup({ mode: "create", preset });
      const openId = consumeOpenRoomRequest();
      if (openId) setSelectedId(openId);
    };
    apply();
    return addNewRoomListener(apply);
  }, []);
  useEffect(() => {
    if (missing) setSelectedId(null);
  }, [missing]);
  useEffect(() => {
    if (!selectedId && rooms.length && !query) setSelectedId(rooms[0]!.roomId);
  }, [query, rooms, selectedId]);

  if (!service) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-ui-base text-foreground-subtle" data-testid="rooms-unavailable">
        Rooms run on this Mac&apos;s local Host and are not available in this window.
      </div>
    );
  }

  const save = async (config: RoomConfig) => {
    if (setup?.mode === "edit") {
      await service.updateRoom({ roomId: setup.room.roomId, config });
    } else {
      const created = await service.createRoom({ config });
      setSelectedId(created.roomId);
    }
    setSetup(null);
  };

  const showRail = rooms.length > 0 || Boolean(query) || Boolean(room);

  return (
    <div className="flex min-h-0 flex-1" data-testid="rooms-view">
      {showRail ? (
      <aside className="flex w-56 shrink-0 flex-col border-r border-border" aria-label="Rooms" data-testid="rooms-rail">
        <div className="flex items-center justify-between gap-2 px-3 pb-2 pt-3">
          <h2 className="px-1 text-ui-sm font-medium text-foreground-subtle">Saved rooms</h2>
          <Button type="button" size="sm" variant="outline" className="h-7 rounded-lg px-2" onClick={() => setSetup({ mode: "create" })} data-testid="rooms-new">
            <PlusIcon aria-hidden="true" />
            New
          </Button>
        </div>
        {rooms.length > 0 || query ? (
          <div className="relative px-3 pb-2">
            <SearchIcon className="pointer-events-none absolute left-5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-subtlest" />
            <Input
              value={query}
              placeholder="Search rooms"
              aria-label="Search rooms"
              className="pl-7"
              onChange={(event) => setQuery(event.target.value)}
              data-testid="rooms-search"
            />
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" role="listbox" aria-label="Rooms list">
          {!loading && rooms.length === 0 ? (
            <p className="px-2 py-3 text-ui-sm text-foreground-subtle">
              {query ? "No room matches." : "No rooms yet."}
            </p>
          ) : null}
          {rooms.map((item) => (
            <button
              key={item.roomId}
              type="button"
              role="option"
              aria-selected={item.roomId === selectedId}
              onClick={() => setSelectedId(item.roomId)}
              data-testid="rooms-list-item"
              className={cn(
                "flex w-full flex-col items-start gap-0.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover",
                item.roomId === selectedId && "bg-selected",
              )}
            >
              <span className="w-full truncate text-ui-base font-medium text-foreground">{item.title}</span>
              <span className="w-full truncate text-ui-sm text-foreground-subtle">
                {TURN_MODE_LABELS[item.turnMode]} · {item.participantNames.join(", ")}
              </span>
              <span className="text-ui-sm text-foreground-subtlest">
                {roomStatusLabel(item.status, item.stopReason)}
                {item.scope.kind === "global" ? " · all projects" : ""}
              </span>
            </button>
          ))}
        </div>
      </aside>
      ) : null}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {room ? (
          <RoomDetail
            service={service}
            room={room}
            streaming={streaming}
            onEdit={() => setSetup({ mode: "edit", room })}
            onDeleted={() => {
              setSelectedId(null);
              toast("Deleted the room.");
            }}
            onContinueAsTask={(prompt, current) =>
              onContinueAsTask(
                prompt,
                current.config.scope.kind === "project"
                  ? {
                      workspacePath: current.config.scope.workspacePath,
                      ...(current.config.scope.workspaceIdentity ? { workspaceIdentity: current.config.scope.workspaceIdentity } : {}),
                    }
                  : null,
              )
            }
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <PageShell width="wide" className="gap-6">
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border/70 pb-5">
                <div className="min-w-0 space-y-1">
                  <h1 className="text-ui-xl font-semibold text-foreground">Rooms</h1>
                  <p className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
                    Let two or more models debate, brainstorm, or review a topic together — and jump in whenever you like.
                  </p>
                </div>
                {!showRail ? (
                  <Button type="button" size="default" onClick={() => setSetup({ mode: "create" })} data-testid="rooms-new">
                    <PlusIcon aria-hidden="true" />
                    New room
                  </Button>
                ) : null}
              </div>
              {modelRead.state.status === "ready" && !hasModels ? (
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 pb-4" data-testid="rooms-need-models">
                  <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
                    No models are configured yet. Add at least one local or cloud model in Models before starting a room.
                  </p>
                  {onOpenModels ? (
                    <Button type="button" size="sm" variant="outline" onClick={onOpenModels} data-testid="rooms-open-models">
                      Open Models
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <div className="space-y-3">
                <h2 className="text-ui-lg font-medium text-foreground">Quick-start presets</h2>
                <div className="grid gap-3 sm:grid-cols-2" data-testid="rooms-preset-gallery">
                  {LANDING_PRESETS.map((presetId) => {
                    const preset = ROOM_PRESETS[presetId];
                    const Icon = PRESET_ICONS[presetId] ?? MessageCircleIcon;
                    return (
                      <button
                        key={presetId}
                        type="button"
                        data-testid={`rooms-landing-preset-${presetId}`}
                        onClick={() => setSetup({ mode: "create", preset: presetId })}
                        className="group flex h-full flex-col items-start gap-2.5 rounded-xl border border-card-border bg-card p-4 text-left transition-colors hover:border-border-hover hover:bg-surface-hover"
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="flex size-8 items-center justify-center rounded-lg border border-border bg-surface text-foreground-subtle transition-colors group-hover:text-foreground">
                            <Icon className="size-4" aria-hidden="true" />
                          </span>
                          <span className="whitespace-nowrap rounded-md bg-surface px-1.5 py-0.5 text-ui-xs tabular-nums text-foreground-subtle">
                            {preset.seats.length} models
                          </span>
                        </div>
                        <div className="w-full space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 truncate text-ui-base font-medium leading-5 text-foreground">{preset.label}</span>
                            <ChevronRightIcon
                              className="size-4 shrink-0 text-foreground-subtle transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
                              aria-hidden="true"
                            />
                          </div>
                          <span className="block text-ui-sm leading-5 text-foreground-subtle">{preset.description}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </PageShell>
          </div>
        )}
      </main>
      {setup ? (
        <RoomSetupDialog
          view={view}
          projectScope={projectScope}
          {...(onOpenModels ? { onOpenModels } : {})}
          {...(setup.mode === "edit" ? { existing: setup.room } : setup.preset ? { initialPreset: setup.preset } : {})}
          onSave={save}
          onClose={() => setSetup(null)}
        />
      ) : null}
    </div>
  );
}
