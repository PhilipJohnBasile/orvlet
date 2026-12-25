// The "new room" form of the rooms surfaces (specs/bot-rooms.md): title (its slug is the
// channel), an optional brief, and the bots to invite. Presentation only — the panel owns the
// field state and performs the change through the rooms service.
import { useId } from "react";
import { Trash2Icon } from "lucide-react";
import type { TeamRoomTemplate } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import type { AgentProfileMenuItem } from "@/v4/composer/agentProfileMenuItems.js";

const SCRATCH_TEMPLATE_VALUE = "__orvlet_room_scratch__";

export function TeamRoomCreateForm({
  title,
  instructions,
  slugPreview,
  profiles,
  memberIds,
  pending,
  profilesError,
  stacked,
  noun = "room",
  onTitleChange,
  onInstructionsChange,
  onMemberToggle,
  onSubmit,
  onCancel,
  cancelLabel = "Cancel",
  activePresetLabel,
  hideTemplateSelect = false,
  templates = [],
  templateId = "",
  onTemplateChange,
  onDeleteTemplate,
}: {
  templates?: readonly TeamRoomTemplate[];
  templateId?: string;
  onTemplateChange?: (templateId: string) => void;
  onDeleteTemplate?: (templateId: string) => void;
  title: string;
  instructions: string;
  slugPreview: string;
  profiles: readonly AgentProfileMenuItem[];
  memberIds: ReadonlySet<string>;
  pending: boolean;
  profilesError: string | null;
  stacked: boolean;
  noun?: "room" | "channel";
  onTitleChange: (value: string) => void;
  onInstructionsChange: (value: string) => void;
  onMemberToggle: (profileId: string, selected: boolean) => void;
  onSubmit: () => void;
  onCancel?: () => void;
  cancelLabel?: string;
  activePresetLabel?: string | null;
  hideTemplateSelect?: boolean;
}) {
  const idPrefix = useId();
  const templateSelectId = `${idPrefix}-template`;
  const nameInputId = `${idPrefix}-name`;
  const briefInputId = `${idPrefix}-brief`;
  const submitLabel = noun === "channel" ? "Create channel" : "Create room";
  const titleAriaLabel = noun === "channel" ? "Channel name" : "Title of a new room";
  const briefAriaLabel = noun === "channel" ? "Channel brief" : "Brief of a new room";
  return (
    <form
      className={stacked ? "flex w-full flex-col gap-3" : "flex flex-col gap-2 px-2"}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {!hideTemplateSelect && templates.length > 0 && onTemplateChange ? (
        <div className={stacked ? "flex flex-col gap-1" : undefined}>
          {stacked ? (
            <label htmlFor={templateSelectId} className="text-ui-base font-medium text-foreground">
              Template
            </label>
          ) : null}
          <Select
            value={templateId || SCRATCH_TEMPLATE_VALUE}
            onValueChange={(value) => onTemplateChange(value === SCRATCH_TEMPLATE_VALUE ? "" : value)}
          >
            <SelectTrigger
              id={stacked ? templateSelectId : undefined}
              className={stacked ? "h-8 w-full min-w-0 rounded-lg text-ui-base" : "h-8 min-w-0 rounded-lg text-ui-base"}
              aria-label="Start from a template"
              data-testid="room-template-select"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={SCRATCH_TEMPLATE_VALUE}>
                {activePresetLabel ? `Quick-start (${activePresetLabel})` : "Start from scratch"}
              </SelectItem>
              {templates.map((template) => (
                <SelectItem key={template.id} value={template.id}>
                  {template.name}
                  {template.builtIn ? "" : " (mine)"}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      {templateId ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui-sm text-foreground-subtle" data-testid="room-template-note">
            {templates.find((template) => template.id === templateId)?.description} Its bots, roles, brief and documents come with it.
          </span>
          {onDeleteTemplate && templates.find((template) => template.id === templateId)?.builtIn === false ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={pending}
              data-testid="room-template-delete"
              aria-label={`Delete template ${templates.find((template) => template.id === templateId)?.name ?? ""}`}
              onClick={() => onDeleteTemplate(templateId)}
            >
              <Trash2Icon className="size-3.5" aria-hidden="true" />
              Delete template
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className={stacked ? "flex flex-col gap-2.5" : "flex flex-wrap items-center gap-2"}>
        <div className={stacked ? "flex flex-col gap-1" : "flex items-center gap-1.5"}>
          {stacked ? (
            <label htmlFor={nameInputId} className="text-ui-base font-medium text-foreground">
              Name
            </label>
          ) : null}
          {stacked ? (
            <div className="relative flex w-full items-center">
              <Input
                id={nameInputId}
                size="default"
                className="w-full rounded-lg pr-28 text-ui-base"
                value={title}
                maxLength={120}
                placeholder="Channel name"
                aria-label={titleAriaLabel}
                onChange={(event) => onTitleChange(event.target.value)}
              />
              <span className="pointer-events-none absolute right-2.5 max-w-28 truncate font-mono text-ui-xs text-foreground-subtle">
                #{slugPreview}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <Input
                size="sm"
                className="w-44"
                value={title}
                maxLength={120}
                placeholder="Channel name"
                aria-label={titleAriaLabel}
                onChange={(event) => onTitleChange(event.target.value)}
              />
              <span className="font-mono text-ui-sm text-foreground-subtle">#{slugPreview}</span>
            </div>
          )}
        </div>
        <div className={stacked ? "flex flex-col gap-1" : "flex items-center gap-1.5"}>
          {stacked ? (
            <label htmlFor={briefInputId} className="text-ui-base font-medium text-foreground">
              Brief (optional)
            </label>
          ) : null}
          {stacked ? (
            <Textarea
              id={briefInputId}
              rows={2}
              className="min-h-14 w-full rounded-lg text-ui-base"
              value={instructions}
              maxLength={2000}
              placeholder="Channel brief (optional)"
              aria-label={briefAriaLabel}
              onChange={(event) => onInstructionsChange(event.target.value)}
            />
          ) : (
            <Input
              size="sm"
              className="w-56"
              value={instructions}
              maxLength={2000}
              placeholder="Channel brief (optional)"
              aria-label={briefAriaLabel}
              onChange={(event) => onInstructionsChange(event.target.value)}
            />
          )}
        </div>
        {!stacked ? (
          <Button type="submit" variant="outline" size="sm" disabled={pending || !title.trim()}>
            {submitLabel}
          </Button>
        ) : null}
      </div>
      {profiles.length > 0 ? (
        <div className={stacked ? "flex flex-col gap-1.5" : "flex flex-wrap items-center gap-x-3 gap-y-1.5"}>
          <div className={stacked ? "space-y-0.5" : "contents"}>
            <span className={stacked ? "block text-ui-base font-medium text-foreground" : "text-ui-sm font-medium text-foreground-subtle"}>
              Agents
            </span>
            {stacked ? (
              <p className="text-ui-xs text-foreground-subtle">
                Checked agents join this channel automatically; you can still @mention any agent.
              </p>
            ) : null}
          </div>
          <div className={stacked ? "flex flex-wrap items-center gap-x-4 gap-y-2" : "flex flex-wrap items-center gap-x-3 gap-y-1.5"}>
            {profiles.map((item) => {
              const checked = memberIds.has(item.id);
              return (
                <label key={item.id} className={stacked ? "flex cursor-pointer items-center gap-2 text-ui-base text-foreground" : "flex cursor-pointer items-center gap-1.5 text-ui-sm text-foreground"}>
                  <Checkbox
                    checked={checked}
                    onCheckedChange={(value) => onMemberToggle(item.id, value === true)}
                  />
                  <span>{item.id === "default" ? "Default agent" : item.name}</span>
                </label>
              );
            })}
          </div>
        </div>
      ) : null}
      {stacked ? (
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <Button type="submit" variant="default" size="default" disabled={pending || !title.trim()}>
            {submitLabel}
          </Button>
          {onCancel ? (
            <Button type="button" variant="ghost" size="default" onClick={onCancel}>
              {cancelLabel}
            </Button>
          ) : null}
        </div>
      ) : null}
      {profilesError ? (
        <span className="text-ui-sm text-destructive">Could not list bot profiles: {profilesError}</span>
      ) : null}
    </form>
  );
}
