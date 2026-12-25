// The new-room form's state and submit (specs/bot-rooms.md, "The messenger surface"): a blank room
// with the chosen bots, or a room from a template. The rooms panel renders it stacked (pane, full
// view) or inline (Agent Manager) and opens the room it created.
import { useState } from "react";
import type { TeamBoardProject } from "@/agent-manager/teamBoardModel.js";
import { teamBoardProjectKey } from "@/agent-manager/teamBoardModel.js";
import { roomSlugFromTitle } from "@/agent-manager/teamRoomsModel.js";
import type { TeamRoomChange, TeamRoomsSnapshot } from "@orvlet/services";
import type { AgentProfileMenuItem } from "@/v4/composer/agentProfileMenuItems.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { TeamRoomCreateForm } from "@/work-chat/TeamRoomCreateForm.js";
import type { useRoomTemplates } from "@/work-chat/useRoomTemplates.js";

export function useRoomCreateForm({
  profiles,
  profilesError,
  pending,
  change,
  templates,
  onCreated,
}: {
  profiles: readonly AgentProfileMenuItem[];
  profilesError: string | null;
  pending: boolean;
  change: (next: TeamRoomChange) => Promise<TeamRoomsSnapshot | null>;
  templates: ReturnType<typeof useRoomTemplates>;
  onCreated: (roomId: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [instructions, setInstructions] = useState("");
  const [memberIds, setMemberIds] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState(false);
  const [nonce, setNonce] = useState(0);
  const slugPreview = roomSlugFromTitle(title);
  const reset = () => {
    setTitle("");
    setInstructions("");
    setMemberIds(new Set());
    setOpen(false);
    setNonce((value) => value + 1);
  };
  const submit = () => {
    const trimmed = title.trim();
    if (!trimmed) return;
    if (templates.templateId) {
      void templates.createFromTemplate(slugPreview, trimmed).then((created) => created && reset());
      return;
    }
    const brief = instructions.trim();
    const members = profiles.filter((item) => memberIds.has(item.id)).map((item) => ({ profileId: item.id }));
    void change({
      kind: "create",
      slug: slugPreview,
      title: trimmed,
      ...(brief ? { instructions: brief } : {}),
      ...(members.length > 0 ? { members } : {}),
    }).then((next) => {
      const created = next?.rooms.find((candidate) => candidate.slug === slugPreview);
      if (created) {
        onCreated(created.id);
        reset();
      }
    });
  };
  const render = (
    stacked: boolean,
    noun: "room" | "channel" = "room",
    onCancel?: () => void,
    options?: { cancelLabel?: string; activePresetLabel?: string | null; hideTemplateSelect?: boolean },
  ) => (
    <TeamRoomCreateForm
      stacked={stacked}
      noun={noun}
      title={title}
      instructions={instructions}
      slugPreview={slugPreview}
      profiles={profiles}
      memberIds={memberIds}
      pending={pending}
      profilesError={profilesError}
      onTitleChange={setTitle}
      onInstructionsChange={setInstructions}
      onMemberToggle={(profileId, selected) =>
        setMemberIds((current) => {
          const next = new Set(current);
          if (selected) next.add(profileId);
          else next.delete(profileId);
          return next;
        })
      }
      onSubmit={submit}
      {...(onCancel ? { onCancel } : {})}
      {...(options?.cancelLabel ? { cancelLabel: options.cancelLabel } : {})}
      {...(options?.activePresetLabel !== undefined ? { activePresetLabel: options.activePresetLabel } : {})}
      {...(options?.hideTemplateSelect ? { hideTemplateSelect: true } : {})}
      templates={templates.templates}
      templateId={templates.templateId}
      onTemplateChange={templates.setTemplateId}
      onDeleteTemplate={(id) => void templates.removeTemplate(id)}
    />
  );
  const openWithPreset = (initialTitle: string, initialInstructions: string, defaultRoleHint?: string) => {
    setTitle(initialTitle);
    setInstructions(initialInstructions);
    if (profiles.length > 0) {
      const hint = defaultRoleHint?.trim().toLowerCase();
      const matched = hint
        ? profiles.find((item) => item.name.toLowerCase().includes(hint) || item.id.toLowerCase().includes(hint))
        : undefined;
      const chosen = matched ?? profiles[0];
      if (chosen) {
        setMemberIds(new Set([chosen.id]));
      }
    }
    setOpen(true);
  };
  return { render, open, setOpen, openWithPreset, nonce, title };
}

/** The project picker shown when more than one local project has rooms. */
export function RoomProjectSelect({
  projects,
  selected,
  onSelect,
  className,
}: {
  projects: readonly TeamBoardProject[];
  selected: TeamBoardProject | null;
  onSelect: (key: string) => void;
  className: string;
}) {
  if (projects.length <= 1) return null;
  return (
    <Select value={selected ? teamBoardProjectKey(selected) : ""} onValueChange={onSelect}>
      <SelectTrigger size="sm" className={`h-7 text-ui-sm ${className}`} aria-label="Project of the bot rooms">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {projects.map((project) => (
          <SelectItem key={teamBoardProjectKey(project)} value={teamBoardProjectKey(project)}>
            {project.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
