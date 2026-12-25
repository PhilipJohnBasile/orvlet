/**
 * The clip picker (specs/terminal-workbench.md, "Clips"): the user's snippets with numbered
 * placeholders, inserted at a terminal prompt (never run) or into the file editor's selection.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  filterContextualClips,
  parseClipPlaceholders,
  renderClipWithValues,
  type ClipScope,
  type ContextualClip,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { sendTextToTerminal, useTerminalInstances } from "@/terminal/terminalInstanceRegistry.js";
import { TerminalTargetSelect, resolveTargetTerminal } from "@/terminal/TerminalTargetSelect.js";
import { useTerminalWorkbenchService } from "@/terminal/useTerminalWorkbench.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export type ClipDestination =
  | { kind: "terminal"; workspaceKey: string; activeSessionId: string | null }
  | { kind: "editor"; insert: (text: string) => boolean; focus?: () => void };

const SCOPES: { value: ClipScope | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "terminal", label: "Terminal" },
  { value: "editor", label: "Editor" },
  { value: "global", label: "Global" },
];

interface ClipDraft {
  id?: string;
  title: string;
  content: string;
  scope: ClipScope;
  trigger: string;
}

export function TerminalClipsDialog({
  open,
  onOpenChange,
  destination,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  destination: ClipDestination;
}) {
  const service = useTerminalWorkbenchService();
  const allTerminals = useTerminalInstances();
  const terminals =
    destination.kind === "terminal"
      ? allTerminals.filter((entry) => entry.workspaceKey === destination.workspaceKey)
      : [];
  const [clips, setClips] = useState<ContextualClip[]>([]);
  const [scope, setScope] = useState<ClipScope | "all">(
    destination.kind === "editor" ? "editor" : "terminal",
  );
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [targetId, setTargetId] = useState<string | null>(
    destination.kind === "terminal" ? destination.activeSessionId : null,
  );
  const [draft, setDraft] = useState<ClipDraft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const insertedFocus = useRef<(() => void) | null>(null);

  const reload = useCallback(async () => {
    if (!service) return;
    try {
      setClips((await service.listClips()).clips);
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    }
  }, [service]);

  useEffect(() => {
    if (open) void reload();
  }, [open, reload]);

  const shown = filterContextualClips(clips, query, scope === "all" ? undefined : scope);
  const selected = shown.find((clip) => clip.id === selectedId) ?? shown[0] ?? null;
  const placeholders = selected ? parseClipPlaceholders(selected.content) : [];
  const rendered = selected ? renderClipWithValues(selected.content, values) : "";
  const target = resolveTargetTerminal(terminals, targetId);

  useEffect(() => {
    setValues({});
    setConfirmDelete(false);
  }, [selected?.id]);

  const insert = () => {
    if (!selected) return;
    if (destination.kind === "editor") {
      if (destination.insert(rendered)) {
        insertedFocus.current = destination.focus ?? null;
        onOpenChange(false);
      } else toast("The editor could not take the clip. Click into the file and try again.");
      return;
    }
    if (!target) return;
    const outcome = sendTextToTerminal(target, rendered);
    if (!outcome.ok) toast(outcome.message);
    else {
      insertedFocus.current = () => target.focus();
      onOpenChange(false);
    }
  };

  const saveDraft = async () => {
    if (!service || !draft) return;
    try {
      const { clip } = await service.saveClip({
        clip: {
          ...(draft.id ? { id: draft.id } : {}),
          title: draft.title,
          content: draft.content,
          scope: draft.scope,
          ...(draft.trigger ? { trigger: draft.trigger } : {}),
        },
      });
      setDraft(null);
      setSelectedId(clip.id);
      await reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex h-[70vh] max-w-4xl flex-col"
        data-testid="terminal-clips"
        onCloseAutoFocus={(event) => {
          const focus = insertedFocus.current;
          insertedFocus.current = null;
          if (!focus) return;
          event.preventDefault();
          focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Clips</DialogTitle>
          <DialogDescription>
            {destination.kind === "editor"
              ? "Insert a snippet into the file at the selection."
              : "Insert a snippet at a terminal prompt. Nothing runs until you press Return."}
          </DialogDescription>
        </DialogHeader>
        {!service ? (
          <p className="text-ui-sm text-foreground-subtle">Not available in this window.</p>
        ) : null}
        {draft ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <Input
              value={draft.title}
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
              placeholder="Title"
              aria-label="Clip title"
            />
            <Textarea
              value={draft.content}
              onChange={(event) => setDraft({ ...draft, content: event.target.value })}
              placeholder="Content. Use ${1:name} for a field."
              aria-label="Clip content"
              className="min-h-40 flex-1 font-mono text-ui-sm"
              spellCheck={false}
            />
            <div className="flex items-center gap-2">
              <Select value={draft.scope} onValueChange={(nextValue) => setDraft({ ...draft, scope: nextValue as ClipScope })}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Where the clip is offered">
<SelectValue />
</SelectTrigger>
<SelectContent>
                <SelectItem value="terminal">Terminal</SelectItem>
                <SelectItem value="editor">Editor</SelectItem>
                <SelectItem value="global">Both</SelectItem>
              </SelectContent>
</Select>
              <Input
                value={draft.trigger}
                onChange={(event) => setDraft({ ...draft, trigger: event.target.value })}
                placeholder="Trigger (optional)"
                aria-label="Trigger"
                className="w-40"
              />
              <span className="flex-1" />
              <Button
                type="button"
                onClick={() => void saveDraft()}
                disabled={!draft.title.trim() || !draft.content.trim()}
              >
                Save clip
              </Button>
              <Button type="button" variant="ghost" onClick={() => setDraft(null)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-[16rem_1fr] gap-3">
            <div className="flex min-h-0 flex-col gap-2">
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search clips"
                aria-label="Search clips"
              />
              <div className="flex flex-wrap gap-1">
                {SCOPES.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className={cn(
                      "rounded-md border px-1.5 py-0.5 text-ui-xs",
                      scope === option.value
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border text-foreground-subtle",
                    )}
                    onClick={() => setScope(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <ul className="min-h-0 flex-1 overflow-auto">
                {shown.map((clip) => (
                  <li key={clip.id}>
                    <button
                      type="button"
                      className={cn(
                        "w-full rounded-md px-2 py-1 text-left hover:bg-hover",
                        selected?.id === clip.id && "bg-hover",
                      )}
                      onClick={() => setSelectedId(clip.id)}
                      data-testid="terminal-clip-item"
                    >
                      <span className="block truncate text-ui-base text-foreground">
                        {clip.title}
                      </span>
                      <span className="block truncate font-mono text-ui-xs text-foreground-subtle">
                        {clip.trigger ?? clip.content.split("\n")[0]}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!service}
                onClick={() =>
                  setDraft({
                    title: "",
                    content: "",
                    scope: destination.kind === "editor" ? "editor" : "terminal",
                    trigger: "",
                  })
                }
              >
                New clip
              </Button>
            </div>
            {selected ? (
              <div className="flex min-h-0 flex-col gap-2 overflow-auto">
                <div className="flex items-center gap-2">
                  <p className="min-w-0 flex-1 truncate text-ui-lg font-medium text-foreground">
                    {selected.title}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!service}
                    onClick={() =>
                      setDraft({
                        id: selected.id,
                        title: selected.title,
                        content: selected.content,
                        scope: selected.scope,
                        trigger: selected.trigger ?? "",
                      })
                    }
                  >
                    Edit
                  </Button>
                  {confirmDelete ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      onClick={() =>
                        void service?.deleteClip({ id: selected.id }).then(() => reload())
                      }
                    >
                      Delete clip
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={!service}
                      onClick={() => setConfirmDelete(true)}
                    >
                      Delete
                    </Button>
                  )}
                </div>
                {placeholders.map((placeholder) => (
                  <label
                    key={placeholder.index}
                    className="flex items-center gap-2 text-ui-sm text-foreground"
                  >
                    <span className="w-32 truncate font-mono">{placeholder.placeholder}</span>
                    <Input
                      value={values[`param${placeholder.index}`] ?? ""}
                      onChange={(event) =>
                        setValues((current) => ({
                          ...current,
                          [`param${placeholder.index}`]: event.target.value,
                        }))
                      }
                      placeholder={placeholder.placeholder}
                      aria-label={placeholder.placeholder}
                    />
                  </label>
                ))}
                <pre
                  className="whitespace-pre-wrap break-all rounded-sm bg-card px-1.5 py-1 font-mono text-ui-sm text-foreground"
                  data-testid="terminal-clip-preview"
                >
                  {rendered}
                </pre>
                <div className="flex items-center gap-2">
                  {destination.kind === "terminal" ? (
                    <TerminalTargetSelect
                      terminals={terminals}
                      value={target?.sessionId ?? null}
                      onChange={setTargetId}
                    />
                  ) : null}
                  <span className="flex-1" />
                  <Button
                    type="button"
                    onClick={insert}
                    disabled={destination.kind === "terminal" && !target}
                  >
                    Insert
                  </Button>
                </div>
              </div>
            ) : (
              <p className="text-ui-sm text-foreground-subtle">No clips match.</p>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
