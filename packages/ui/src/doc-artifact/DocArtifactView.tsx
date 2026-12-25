// Doc artifact view (specs/doc-artifact.md): tabs, a contentEditable rich-text surface, comments with
// Send to agent, and the Cmd+/ shortcut list. All state lives in the DocController.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button.js";
import { mentionsAgent } from "./docArtifactModel.js";
import type { DocController } from "./docArtifactController.js";

export const DOC_SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
  ["Mod+B", "Bold"], ["Mod+I", "Italic"], ["Mod+U", "Underline"], ["Mod+Alt+1", "Heading"],
  ["Mod+Shift+8", "Bulleted list"], ["Mod+T", "New tab"], ["Mod+Alt+M", "Add comment"], ["Mod+/", "Show shortcuts"],
];

const COMMANDS: ReadonlyArray<readonly [string, string, string]> = [
  ["Bold", "bold", ""], ["Italic", "italic", ""], ["Underline", "underline", ""],
  ["Heading", "formatBlock", "h2"], ["List", "insertUnorderedList", ""],
];

function EditorSurface({ html, onChange }: { html: string; onChange: (html: string) => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (ref.current && ref.current.innerHTML !== html) ref.current.innerHTML = html;
  }, [html]);
  return (
    <div
      ref={ref}
      role="textbox"
      aria-multiline="true"
      aria-label="Document text"
      data-testid="doc-editor"
      contentEditable
      suppressContentEditableWarning
      className="min-h-48 rounded-md border p-3 text-ui-base"
      onInput={(event) => onChange(event.currentTarget.innerHTML)}
    />
  );
}

export function DocArtifactView({ controller, onOpenInTask }: { controller: DocController; onOpenInTask?: () => void }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [body, setBody] = useState("");
  const [send, setSend] = useState(false);
  const [sendTouched, setSendTouched] = useState(false);
  const doc = state.doc;
  if (state.status === "loading") return <p role="status">Loading document…</p>;
  if (!doc || state.status === "error") return <p role="alert">{state.message ?? "The document could not be opened."}</p>;
  const tab = doc.tabs.find((t) => t.id === state.activeTabId) ?? doc.tabs[0]!;
  const comments = doc.comments.filter((c) => c.tabId === tab.id);
  const mention = mentionsAgent(body);
  const sendChecked = sendTouched ? send : mention;
  const submit = () => {
    const text = body.trim();
    if (!text) return;
    setBody("");
    setSendTouched(false);
    void controller.comment(text, sendChecked && mention);
  };
  return (
    <section
      aria-label={doc.title}
      className="flex flex-col gap-2"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "/") {
          event.preventDefault();
          setShowShortcuts((value) => !value);
        }
      }}
    >
      <div role="tablist" className="flex flex-wrap items-center gap-1">
        {doc.tabs.map((t) => (
          <Button key={t.id} size="xs" role="tab" aria-selected={t.id === tab.id} variant={t.id === tab.id ? "secondary" : "ghost"}
            data-testid={`doc-tab-${t.id}`} onClick={() => controller.selectTab(t.id)}>{t.title}</Button>
        ))}
        <Button size="xs" variant="ghost" data-testid="doc-new-tab" onClick={() => controller.newTab()}>New tab</Button>
        {doc.tabs.length > 1 ? <Button size="xs" variant="ghost" data-testid="doc-close-tab" onClick={() => controller.closeTab(tab.id)}>Close tab</Button> : null}
        <span role="status" data-testid="doc-save-state" className="ml-auto text-ui-sm text-foreground-subtle">
          {state.saving ? "Saving…" : state.dirty ? "Unsaved changes" : "Saved"}
        </span>
        <Button size="xs" variant="ghost" onClick={() => onOpenInTask?.()} hidden={!onOpenInTask}>Open task</Button>
      </div>
      <div role="toolbar" aria-label="Formatting" className="flex gap-1">
        {COMMANDS.map(([label, command, value]) => (
          <Button key={label} size="xs" variant="ghost" onMouseDown={(e) => e.preventDefault()}
            onClick={() => { (document as unknown as { execCommand?: (c: string, u: boolean, v?: string) => boolean }).execCommand?.(command, false, value || undefined); }}>
            {label}
          </Button>
        ))}
      </div>
      {state.message ? <p role="status" data-testid="doc-message" className="text-ui-sm">{state.message}</p> : null}
      <EditorSurface key={tab.id} html={tab.html} onChange={(html) => controller.edit(html)} />
      <ul aria-label="Comments" className="flex flex-col gap-1">
        {comments.map((c) => (
          <li key={c.id} data-testid={`doc-comment-${c.id}`} data-author={c.author} className={`rounded-md border p-2 text-ui-sm ${c.parentId ? "ml-4" : ""}`}>
            <strong>{c.author === "agent" ? "Agent" : "You"}</strong>{c.resolved ? " (resolved)" : ""}
            {c.sendState === "sent" ? " · sent to agent" : c.sendState === "failed" ? " · send failed" : ""}
            <p>{c.body}</p>
            <Button size="xs" variant="ghost" onClick={() => controller.resolve(c.id, !c.resolved)}>{c.resolved ? "Reopen" : "Resolve"}</Button>
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-1">
        <textarea aria-label="Add a comment" data-testid="doc-comment-body" className="rounded-md border p-2 text-ui-sm"
          value={body} onChange={(e) => setBody(e.target.value)} />
        <label className="flex items-center gap-1 text-ui-sm">
          <input type="checkbox" data-testid="doc-send-to-agent" checked={sendChecked} disabled={!mention}
            onChange={(e) => { setSendTouched(true); setSend(e.target.checked); }} />
          Send to agent
        </label>
        <Button size="xs" data-testid="doc-comment-save" onClick={submit}>Comment</Button>
      </div>
      {showShortcuts ? (
        <div role="dialog" aria-label="Document shortcuts" data-testid="doc-shortcuts" className="rounded-md border p-2 text-ui-sm">
          <ul>{DOC_SHORTCUTS.map(([keys, label]) => <li key={keys}><kbd>{keys}</kbd> {label}</li>)}</ul>
        </div>
      ) : null}
    </section>
  );
}
