/* eslint-disable max-lines -- Room setup dialog keeps presets, participants, turn mode, limits, and validation in one cohesive form. */
// Rooms (specs/model-rooms.md, "Interface"): the setup sheet — presets, title, topic, participants,
// "I take part", turn mode, stop conditions, tools and scope. The Host validates again on save.
import { useEffect, useMemo, useState } from "react";
import { LoaderIcon, PlusIcon } from "lucide-react";
import type { ModelSelectionView } from "@orvlet/services";
import {
  ROOM_LARGE_ROOM_PARTICIPANTS,
  ROOM_LIVE_DEFAULTS,
  ROOM_PRESETS,
  ROOM_PRESET_IDS,
  ROOM_TURN_MODES,
  createRoomConfigFromPreset,
  nextParticipantName,
  nextRoomParticipantId,
  roomConfigProblems,
  roomScaleNotices,
  type RoomConfig,
  type RoomPresetId,
  type RoomScope,
  type RoomSnapshot,
  type RoomTurnMode,
} from "@orvlet/shared/model-rooms";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { attemptModelOptions } from "@/attempts/RunAttemptsDialog.js";
import { RoomParticipantRow } from "@/rooms/RoomParticipantRow.js";
import { LivePaceFields } from "@/rooms/LivePaceFields.js";
import { TURN_MODE_HELP, TURN_MODE_LABELS } from "@/rooms/roomsModel.js";

function numberOrUndefined(value: string): number | undefined {
  const parsed = Number(value);
  return value.trim() && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function adaptRoles(config: RoomConfig, mode: RoomTurnMode): RoomConfig {
  if (mode === "live") {
    return {
      ...config,
      turnMode: mode,
      live: config.live ?? { ...ROOM_LIVE_DEFAULTS },
      participants: config.participants.map((participant) => ({ ...participant, role: "speaker" as const })),
    };
  }
  // Roles that the new mode does not have become speakers; a debate gets a judge (the last seat).
  let participants = config.participants.map((participant) =>
    (participant.role === "moderator" && mode !== "moderated") || (participant.role === "judge" && mode !== "debate")
      ? { ...participant, role: "speaker" as const }
      : participant,
  );
  if (mode === "debate" && !participants.some((participant) => participant.role === "judge") && participants.length >= 3) {
    participants = participants.map((participant, index) => (index === participants.length - 1 ? { ...participant, role: "judge" as const } : participant));
  }
  return { ...config, turnMode: mode, participants };
}

export function RoomSetupDialog({
  view,
  projectScope,
  existing,
  initialPreset,
  onOpenModels,
  onSave,
  onClose,
}: {
  view: ModelSelectionView | null;
  /** The current project, or null when rooms can only be global (a remote project). */
  projectScope: Extract<RoomScope, { kind: "project" }> | null;
  existing?: RoomSnapshot;
  /** Create mode: the preset the entry point asked for (the chat Debate room action: "debate"). */
  initialPreset?: RoomPresetId;
  onOpenModels?: () => void;
  onSave: (config: RoomConfig) => Promise<void>;
  onClose: () => void;
}) {
  const models = useMemo(() => attemptModelOptions(view).map((option) => option.selection), [view]);
  const defaultScope: RoomScope = projectScope ?? { kind: "global" };
  const firstPreset = existing ? "blank" : (initialPreset ?? "blank");
  const [preset, setPreset] = useState<RoomPresetId>(firstPreset);
  const [config, setConfig] = useState<RoomConfig | null>(() => existing?.config ?? createRoomConfigFromPreset(firstPreset, models, defaultScope));
  const [tokenBudget, setTokenBudget] = useState(existing?.config.limits.maxTotalTokens?.toString() ?? "");
  const [costBudget, setCostBudget] = useState(existing?.config.limits.maxCostUsd?.toString() ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draft = config;
  // The model list may arrive after the sheet opens.
  useEffect(() => {
    if (!config && models.length) setConfig(createRoomConfigFromPreset(firstPreset, models, projectScope ?? { kind: "global" }));
  }, [config, firstPreset, models, projectScope]);
  const spoken = new Set(
    existing?.messages.flatMap((message) => (message.speaker?.kind === "model" ? [message.speaker.participantId] : [])) ?? [],
  );

  const full: RoomConfig | null = draft
    ? {
        ...draft,
        limits: {
          ...draft.limits,
          ...(numberOrUndefined(tokenBudget) ? { maxTotalTokens: Math.floor(numberOrUndefined(tokenBudget)!) } : { maxTotalTokens: undefined }),
          ...(numberOrUndefined(costBudget) ? { maxCostUsd: numberOrUndefined(costBudget) } : { maxCostUsd: undefined }),
        },
      }
    : null;
  const problems = full ? roomConfigProblems(full) : [];
  if (full && !full.topic.trim()) problems.unshift("Write the topic the models should discuss.");
  // There is no participant cap: large rooms get honest, non-blocking notices instead.
  const scaleNotices = full ? roomScaleNotices(full) : [];
  const largeRoom = (draft?.participants.length ?? 0) >= ROOM_LARGE_ROOM_PARTICIPANTS;

  const update = (patch: Partial<RoomConfig>) => setConfig((current) => (current ? { ...current, ...patch } : current));
  const choosePreset = (id: RoomPresetId) => {
    setPreset(id);
    const next = createRoomConfigFromPreset(id, models, draft?.scope ?? defaultScope, draft?.topic ?? "");
    if (next) setConfig(next);
  };

  const save = async () => {
    if (!full || problems.length) return;
    setPending(true);
    setError(null);
    try {
      const clean: RoomConfig = {
        ...full,
        limits: Object.fromEntries(Object.entries(full.limits).filter(([, value]) => value !== undefined)) as RoomConfig["limits"],
      };
      await onSave(clean);
    } catch (nextError) {
      setError((nextError instanceof Error ? nextError.message : String(nextError)).replace(/^Error:\s*/u, ""));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (!open && !pending ? onClose() : undefined)}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl" data-testid="room-setup-dialog">
        <DialogHeader className="shrink-0 border-b border-border/60 px-6 pt-5 pb-3">
          <DialogTitle className="text-ui-lg font-semibold">{existing ? "Room settings" : "New room"}</DialogTitle>
          <DialogDescription>
            Models talk to each other one at a time; you can watch, join in, or steer who speaks. Tools are off unless you turn
            them on.
          </DialogDescription>
        </DialogHeader>
        {!draft ? (
          <div className="m-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface/70 px-4 py-3.5" data-testid="room-setup-no-models">
            <div className="space-y-0.5">
              <div className="text-ui-base font-medium text-foreground">No models configured yet</div>
              <p className="text-ui-sm text-foreground-subtle">Add at least one local or cloud model in Models first.</p>
            </div>
            {onOpenModels ? (
              <Button
                type="button"
                size="sm"
                data-testid="room-setup-open-models"
                onClick={() => {
                  onClose();
                  onOpenModels();
                }}
              >
                Open Models
              </Button>
            ) : null}
          </div>
        ) : (
          <form
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 pt-4 pb-8">
            {!existing ? (
              <div role="radiogroup" aria-label="Preset" className="flex flex-wrap gap-1">
                {ROOM_PRESET_IDS.map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={preset === id}
                    title={ROOM_PRESETS[id].description}
                    data-testid={`room-preset-${id}`}
                    onClick={() => choosePreset(id)}
                    className={cn(
                      "h-7 rounded-md px-2 text-ui-sm text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground",
                      preset === id && "bg-selected font-medium text-foreground",
                    )}
                  >
                    {ROOM_PRESETS[id].label}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="room-title">Title</Label>
              <Input id="room-title" value={draft.title} maxLength={120} onChange={(event) => update({ title: event.target.value })} data-testid="room-title" />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="room-topic">Topic</Label>
              <Textarea
                id="room-topic"
                value={draft.topic}
                rows={3}
                autoFocus
                placeholder="What should they discuss? For example: Should a small team write its backend in Rust or Go?"
                onChange={(event) => update({ topic: event.target.value })}
                data-testid="room-topic"
              />
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-ui-base text-foreground" data-testid="room-participant-count">
                Participants · {draft.participants.length} {draft.participants.length === 1 ? "model" : "models"}
              </span>
              <div
                className={cn("flex flex-col gap-2", largeRoom && "max-h-[50vh] overflow-y-auto pr-1")}
                data-testid="room-participant-list"
                data-large-room={largeRoom ? "true" : undefined}
              >
                {draft.participants.map((participant, index) => (
                  <RoomParticipantRow
                    key={participant.id}
                    participant={participant}
                    index={index}
                    view={view}
                    turnMode={draft.turnMode}
                    canRemove={draft.participants.length > 2 && !spoken.has(participant.id)}
                    onChange={(next) => update({ participants: draft.participants.map((entry) => (entry.id === participant.id ? next : entry)) })}
                    onRemove={() => update({ participants: draft.participants.filter((entry) => entry.id !== participant.id) })}
                  />
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={models.length === 0}
                  onClick={() => {
                    const index = draft.participants.length;
                    update({
                      participants: [
                        ...draft.participants,
                        {
                          id: nextRoomParticipantId(draft.participants),
                          // Letters A–Z first, then numbers: names stay valid and distinct at any count.
                          name: nextParticipantName(draft.participants, index),
                          colorIndex: index % 9,
                          selection: { ...models[index % models.length]! },
                          persona: "",
                          role: "speaker",
                        },
                      ],
                    });
                  }}
                  data-testid="room-add-participant"
                >
                  <PlusIcon />
                  Add a model
                </Button>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="room-user-participates"
                    checked={draft.userParticipates}
                    onCheckedChange={(value) => update({ userParticipates: value === true })}
                    data-testid="room-user-participates"
                  />
                  <Label htmlFor="room-user-participates">I take part (the room waits for my turn)</Label>
                </div>
              </div>
              {scaleNotices.length ? (
                <ul className="list-disc pl-5 text-ui-sm text-foreground-subtle" role="status" data-testid="room-scale-notices">
                  {scaleNotices.map((notice) => (
                    <li key={notice.id} data-notice={notice.id}>
                      {notice.text}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-24 shrink-0 text-ui-base text-foreground">Turns</span>
              <Select value={draft.turnMode} onValueChange={(value) => setConfig(adaptRoles(draft, value as RoomTurnMode))}>
                <SelectTrigger className="w-56" aria-label="Turn-taking mode" data-testid="room-turn-mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ROOM_TURN_MODES.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {TURN_MODE_LABELS[mode]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {draft.turnMode === "debate" ? (
                <label className="flex items-center gap-2 text-ui-base text-foreground">
                  Rounds
                  <Input
                    type="number"
                    min={1}
                    max={10}
                    className="w-20"
                    value={draft.debateRounds}
                    onChange={(event) => update({ debateRounds: Math.min(10, Math.max(1, Math.floor(Number(event.target.value) || 1))) })}
                    data-testid="room-debate-rounds"
                  />
                </label>
              ) : null}
              <span className="text-ui-sm text-foreground-subtle">{TURN_MODE_HELP[draft.turnMode]}</span>
            </div>
            {draft.turnMode === "live" ? <LivePaceFields live={draft.live ?? ROOM_LIVE_DEFAULTS} onChange={(live) => update({ live })} /> : null}
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-ui-base text-foreground">Stop when</legend>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-ui-base text-foreground">
                  Max turns
                  <Input
                    type="number"
                    min={1}
                    max={200}
                    className="w-20"
                    value={draft.limits.maxTurns}
                    onChange={(event) => update({ limits: { ...draft.limits, maxTurns: Math.min(200, Math.max(1, Math.floor(Number(event.target.value) || 1))) } })}
                    data-testid="room-max-turns"
                  />
                </label>
                <label className="flex items-center gap-2 text-ui-base text-foreground">
                  Token budget
                  <Input type="number" min={1} className="w-28" placeholder="none" value={tokenBudget} onChange={(event) => setTokenBudget(event.target.value)} />
                </label>
                <label className="flex items-center gap-2 text-ui-base text-foreground">
                  Cost budget ($)
                  <Input type="number" min={0} step="0.01" className="w-24" placeholder="none" value={costBudget} onChange={(event) => setCostBudget(event.target.value)} />
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-4">
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="room-consensus"
                    checked={draft.limits.stopOnConsensus}
                    disabled={draft.turnMode === "debate"}
                    onCheckedChange={(value) => update({ limits: { ...draft.limits, stopOnConsensus: value === true } })}
                  />
                  <Label htmlFor="room-consensus">They agree (CONSENSUS, or the moderator says DONE)</Label>
                </div>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="room-loop"
                    checked={draft.limits.loopDetection}
                    onCheckedChange={(value) => update({ limits: { ...draft.limits, loopDetection: value === true } })}
                  />
                  <Label htmlFor="room-loop">They start repeating themselves</Label>
                </div>
              </div>
            </fieldset>
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-24 shrink-0 text-ui-base text-foreground">Tools</span>
              <Select
                value={draft.tools.mode}
                onValueChange={(value) => update({ tools: { ...draft.tools, mode: value as RoomConfig["tools"]["mode"] } })}
              >
                <SelectTrigger className="w-72" aria-label="Tools" data-testid="room-tools">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">Off — conversation only</SelectItem>
                  <SelectItem value="read-only" disabled={draft.scope.kind !== "project"}>
                    Read-only: read files, search, web (this project)
                  </SelectItem>
                </SelectContent>
              </Select>
              {draft.tools.mode === "read-only" ? (
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="room-ask-every"
                    checked={draft.tools.askEveryUse}
                    onCheckedChange={(value) => update({ tools: { ...draft.tools, askEveryUse: value === true } })}
                  />
                  <Label htmlFor="room-ask-every">Ask before each tool use</Label>
                </div>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-24 shrink-0 text-ui-base text-foreground">Saved in</span>
              <Select
                value={draft.scope.kind}
                onValueChange={(value) =>
                  update(
                    value === "project" && projectScope
                      ? { scope: projectScope }
                      : { scope: { kind: "global" }, tools: { ...draft.tools, mode: "off" } },
                  )
                }
              >
                <SelectTrigger className="w-56" aria-label="Where the room is saved" data-testid="room-scope">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="project" disabled={!projectScope}>
                    This project
                  </SelectItem>
                  <SelectItem value="global">All projects</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {problems.length ? (
              <ul className="list-disc pl-5 text-ui-sm text-foreground-subtle" data-testid="room-setup-problems">
                {problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            ) : null}
            {error ? (
              <p className="text-ui-base text-destructive" role="alert">
                {error}
              </p>
            ) : null}
            </div>
            <DialogFooter className="shrink-0 border-t border-border/60 bg-background px-6 py-3">
              <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={pending || problems.length > 0} data-testid="room-setup-save">
                {pending ? <LoaderIcon className="animate-spin" /> : null}
                {existing ? "Save" : "Create room"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
