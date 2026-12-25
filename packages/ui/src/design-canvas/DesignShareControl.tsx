// "Share" on a prototype frame (specs/design-mode.md, row 2897): a folder-shaped bundle next to the
// design, and an opt-in LAN link with one identity per person. Editors chat with the task's agent in
// the same thread; the owner's panel shows the shared thread and can reply.
import { useEffect, useRef, useState } from "react";
import { DownloadIcon, RadioIcon, Share2Icon } from "lucide-react";
import { usePlatform } from "@/hooks/usePlatform.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { useWorkspaceServices, useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { baseNameOf, createDesignShareBundle, DESIGN_IMPORT_ADVISORY, DESIGN_SHARE_ACCESS, DESIGN_SHARE_ADVISORY, importDesignBundle, isShareAccess, recordAgentRevisionIfChanged, type DesignShareAccess, type DesignShareFilePort } from "./designShare.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

interface Person {
  name: string;
  access: DesignShareAccess;
}

interface ShareMessage {
  id: string;
  author: string;
  access: string;
  kind: "comment" | "chat";
  text: string;
  element?: string;
  at: string;
}

function Thread({ messages }: { messages: ShareMessage[] }) {
  return (
    <ul className="max-h-40 space-y-1 overflow-auto text-ui-xs" data-testid="design-share-thread">
      {messages.length === 0 ? <li className="text-foreground-subtle">No comments or messages yet.</li> : null}
      {messages.map((message) => (
        <li key={message.id} data-testid="design-share-thread-item" data-kind={message.kind} data-author={message.author} className="rounded border border-border px-1 py-0.5">
          <span className="font-medium">{message.author}</span>
          <span className="text-foreground-subtle"> · {message.access}{message.element ? ` · ${message.element}` : ""}</span>
          <p className="whitespace-pre-wrap">{message.text}</p>
        </li>
      ))}
    </ul>
  );
}

export function DesignShareControl({ tab, path, versionHash }: { tab: ArtifactSidePaneTab; path: string; versionHash?: string }) {
  const services = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const files = resolution.services.fileService as unknown as DesignShareFilePort | undefined;
  const { artifactService, orvletTaskService } = services;
  const comments = useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
  });
  const [open, setOpen] = useState(false);
  const [access, setAccess] = useState<DesignShareAccess>("view");
  const [author, setAuthor] = useState("");
  const [people, setPeople] = useState<Person[]>([]);
  const [personName, setPersonName] = useState("");
  const [personAccess, setPersonAccess] = useState<DesignShareAccess>("comment");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [shareId, setShareId] = useState<string | null>(null);
  const [shareUrl, setShareUrl] = useState("");
  const [links, setLinks] = useState<Array<{ name: string; access: string; url: string }>>([]);
  const [note, setNote] = useState<string | null>(null);
  const [messages, setMessages] = useState<ShareMessage[]>([]);
  const [chat, setChat] = useState("");
  const forwarded = useRef(new Set<string>());
  const replying = useRef(false);

  // A changed design file that the app did not write itself is the agent's revision; log it when the design has a share bundle.
  useEffect(() => {
    void recordAgentRevisionIfChanged(files, tab.workspacePath, path);
  }, [files, tab.workspacePath, path, versionHash]);

  const scope = {
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
  };

  const create = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (artifactService?.writeDesignShareBundle) {
        const result = await artifactService.writeDesignShareBundle({ ...scope, designPath: path, access, author, people });
        setFolder(result.folder);
        setDone("index.html, share.json, revisions.json, README.txt");
        toast(`Share bundle written to ${result.folder}.`);
      } else if (files) {
        const result = await createOldBundle(files);
        if (!result.ok) {
          setDone(null);
          toast(result.message, { variant: "warning" });
          return;
        }
        setDone(`${baseNameOf(result.paths.html)}, ${baseNameOf(result.paths.json)}, ${baseNameOf(result.paths.log)}`);
        toast("Share bundle written next to the design.");
      }
    } catch (error) {
      logger.warn("[design-share] writing the bundle failed", { error: error instanceof Error ? error.message : "unknown" });
      toast(error instanceof Error ? error.message : "The share bundle could not be written.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const createOldBundle = async (port: DesignShareFilePort) => {
    return createDesignShareBundle(port, { workspaceRoot: tab.workspacePath, designPath: path, access, author });
  };

  const start = async () => {
    if (!artifactService?.startDesignShare || busy) return;
    if (people.length === 0) {
      toast("Add at least one person with view, comment or edit.", { variant: "warning" });
      return;
    }
    setBusy(true);
    try {
      const state = await artifactService.startDesignShare({ ...scope, designPath: path, access, author, people });
      setShareId(state.shareId);
      setShareUrl(state.url);
      setLinks(state.people.map((person) => ({ name: person.name, access: person.access, url: person.url })));
      setNote(state.note ?? null);
      setFolder(state.folder ?? folder);
      toast(`LAN link open on ${state.address}:${state.port} for ${state.people.length} people.`);
    } catch (error) {
      toast(error instanceof Error ? error.message : "The LAN link could not start.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    if (!artifactService?.designShareStop || !shareId) return;
    try {
      await artifactService.designShareStop({ ...scope, shareId });
    } finally {
      setShareId(null);
      setLinks([]);
      setShareUrl("");
    }
  };

  const post = async () => {
    if (!artifactService?.designSharePost || !shareId || !chat.trim()) return;
    const text = chat.trim();
    setChat("");
    await artifactService.designSharePost({ ...scope, shareId, author: "owner", text });
    void refreshState();
  };

  const refreshState = async () => {
    if (!artifactService?.designShareState || !shareId) return;
    try {
      const state = await artifactService.designShareState({ ...scope, shareId });
      setMessages(state.thread);
      setLinks(state.people.map((person) => ({ name: person.name, access: person.access, url: person.url })));
      setShareUrl(state.url);
      setNote(state.note ?? null);
    } catch {
      // A stopped share is not an error to show.
    }
  };

  // Poll the room; forward each new editor chat to the task's agent and post its reply back.
  useEffect(() => {
    if (!shareId) return;
    let cancelled = false;
    const tick = async () => {
      if (cancelled) return;
      await refreshState();
      const state = await artifactService?.designShareState?.({ ...scope, shareId }).catch(() => null);
      if (!state || cancelled) return;
      const incoming = state.thread.filter((message) => message.kind === "chat" && message.access !== "agent" && !forwarded.current.has(message.id));
      for (const message of incoming) {
        forwarded.current.add(message.id);
        const before = await orvletTaskService?.getTaskSnapshot({ ...scope, messageLimit: 30 }).catch(() => null);
        const known = new Set((before?.messages ?? []).map((entry) => entry.id).filter(Boolean));
        const sent = await comments.sendPrompt(
          `A shared design editor (${message.author}, ${message.access === "edit" ? "edit" : "comment"} access) wrote in the design's shared thread about ${baseNameOf(path)}: "${message.text.slice(0, 800)}". Apply the change to that file in place and reply to them briefly with what you did.`,
          [],
        );
        if (!sent.ok) continue;
        if (replying.current) continue;
        replying.current = true;
        const sentAt = Date.now();
        try {
          let reply = "";
          for (let attempt = 0; attempt < 40 && !reply && !cancelled; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 750));
            const snapshot = await orvletTaskService?.getTaskSnapshot({ ...scope, messageLimit: 30 }).catch(() => null);
            const answer = [...(snapshot?.messages ?? [])].reverse().find((entry) => entry.role === "assistant" && !known.has(entry.id ?? "") && (entry.timestamp ?? 0) >= sentAt);
            reply = answer?.content?.trim() ?? "";
          }
          if (reply) await artifactService?.designSharePost?.({ ...scope, shareId, author: "agent", text: reply.slice(0, 2_000) });
        } finally {
          replying.current = false;
        }
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 1_500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the room is addressed by shareId; scope fields do not change under it.
  }, [shareId]);

  return (
    <div className="space-y-1" data-testid="design-share">
      <Button size="xs" variant="outline" disabled={!files && !artifactService?.writeDesignShareBundle} data-testid="design-share-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Share2Icon className="size-3.5" /> Share
      </Button>
      {open ? (
        <div className="max-w-[34rem] space-y-1 rounded-md border border-border p-2 text-ui-sm" data-testid="design-share-panel">
          <div className="flex flex-wrap items-center gap-1">
            <Select value={access} onValueChange={(nextValue) => isShareAccess(nextValue) && setAccess(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Access level" data-testid="design-share-access">
<SelectValue />
</SelectTrigger>
<SelectContent>
              {DESIGN_SHARE_ACCESS.map((level) => (
                <SelectItem value={level} key={level}>{level}</SelectItem>
              ))}
            </SelectContent>
</Select>
            <input
              aria-label="Your name for the revision log"
              value={author}
              onChange={(event) => setAuthor(event.target.value)}
              placeholder="Your name"
              className="h-7 min-w-32 flex-1 rounded-md border border-input-border bg-transparent px-2 text-ui-sm text-foreground"
              data-testid="design-share-author"
            />
            <Button size="xs" disabled={busy} data-testid="design-share-create" onClick={() => void create()}>Write bundle</Button>
          </div>
          <p className="text-foreground-subtle" data-testid="design-share-advisory">{DESIGN_SHARE_ADVISORY}</p>
          <p className="text-foreground-subtle" data-testid="design-share-lan">The LAN link is served by this Mac only while the app is open; each person&apos;s identity is enforced by the listener. Stop it to close the link.</p>
          <div className="space-y-1 rounded border border-border p-1" data-testid="design-share-people">
            <p className="text-foreground-subtle">People with a link</p>
            <div className="flex flex-wrap items-center gap-1">
              <input aria-label="Person's name" value={personName} onChange={(event) => setPersonName(event.target.value)} placeholder="Name" className="h-7 w-32 rounded border border-input-border bg-transparent px-2" data-testid="design-share-person-name" />
              <Select value={personAccess} onValueChange={(nextValue) => isShareAccess(nextValue) && setPersonAccess(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Person's access" data-testid="design-share-person-access">
<SelectValue />
</SelectTrigger>
<SelectContent>
                {DESIGN_SHARE_ACCESS.map((level) => <SelectItem value={level} key={level}>{level}</SelectItem>)}
              </SelectContent>
</Select>
              <Button size="xs" variant="outline" disabled={!personName.trim()} data-testid="design-share-add-person" onClick={() => {
                const name = personName.trim();
                if (!name || people.some((person) => person.name.toLowerCase() === name.toLowerCase())) return;
                setPeople([...people, { name, access: personAccess }]);
                setPersonName("");
              }}>Add</Button>
            </div>
            {people.length > 0 ? (
              <ul className="flex flex-wrap gap-1">
                {people.map((person) => (
                  <li key={person.name} className="flex items-center gap-1 rounded border border-border px-1" data-testid="design-share-person" data-name={person.name} data-access={person.access}>
                    <span>{person.name}</span>
                    <span className="text-foreground-subtle">{person.access}</span>
                    <button type="button" aria-label={`Remove ${person.name}`} className="text-foreground-subtle" data-testid="design-share-person-remove" onClick={() => setPeople(people.filter((entry) => entry.name !== person.name))}>×</button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {shareId ? (
              <Button size="xs" variant="outline" data-testid="design-share-lan-stop" onClick={() => void stop()}>Stop LAN link</Button>
            ) : (
              <Button size="xs" variant="outline" disabled={busy || !artifactService?.startDesignShare} data-testid="design-share-lan-start" onClick={() => void start()}>
                <RadioIcon className="size-3.5" /> Start LAN link
              </Button>
            )}
            {shareUrl ? <span className="font-mono text-ui-xs" data-testid="design-share-share-url">{shareUrl}</span> : null}
          </div>
          {links.length > 0 ? (
            <ul className="space-y-0.5" data-testid="design-share-links">
              {links.map((link) => (
                <li key={link.name} className="font-mono text-ui-xs" data-testid="design-share-person-url" data-name={link.name} data-access={link.access}>
                  {link.name} ({link.access}): {link.url}
                </li>
              ))}
            </ul>
          ) : null}
          {note ? <p className="text-ui-xs text-foreground-subtle" data-testid="design-share-lan-note">{note}</p> : null}
          {folder ? <p className="font-mono text-ui-xs text-foreground-subtle" data-testid="design-share-folder">{folder}</p> : null}
          {done ? <p className="text-foreground" data-testid="design-share-done">{`Wrote ${done} in ${folder ?? "the design folder"}.`}</p> : null}
          {shareId ? (
            <div className="space-y-1 border-t border-border pt-1">
              <p className="text-foreground-subtle">Shared thread (also the task&apos;s chat)</p>
              <Thread messages={messages} />
              <div className="flex items-center gap-1">
                <input aria-label="Message the shared thread" value={chat} onChange={(event) => setChat(event.target.value)} placeholder="Reply in the shared thread…" className="h-7 min-w-0 flex-1 rounded border border-input-border bg-transparent px-2" data-testid="design-share-chat-input" />
                <Button size="xs" variant="outline" disabled={!chat.trim()} data-testid="design-share-chat-send" onClick={() => void post()}>Send</Button>
              </div>
              <p className="text-ui-xs text-foreground-subtle">A commenter&apos;s or editor&apos;s message is forwarded to this task&apos;s agent, and its reply is posted back here.</p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** "Import bundle" on the canvas toolbar: picks a share bundle's standalone HTML in this project and creates a new prototype from it. */
export function DesignImportBundleButton({ tab, create, disabled }: { tab: ArtifactSidePaneTab; create: () => Promise<string | null>; disabled?: boolean }) {
  const platform = usePlatform();
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const files = resolution.services.fileService as unknown as DesignShareFilePort | undefined;
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!files || !platform.selectFiles || busy) return;
    setBusy(true);
    try {
      const picked = (await platform.selectFiles())[0];
      if (!picked) return;
      const result = await importDesignBundle(files, { workspaceRoot: tab.workspacePath, bundlePath: picked, createTarget: create });
      if (result.ok) toast(`Imported the bundle as a new prototype${result.access ? ` (shared as ${result.access})` : ""}. ${DESIGN_IMPORT_ADVISORY}`);
      else toast(result.message, { variant: "warning" });
    } catch (error) {
      logger.warn("[design-share] importing the bundle failed", { error: error instanceof Error ? error.message : "unknown" });
      toast("The bundle could not be imported.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button size="xs" variant="outline" disabled={disabled || busy || !files || !platform.selectFiles} data-testid="design-import-bundle" onClick={() => void run()}>
      <DownloadIcon className="size-3.5" /> Import bundle
    </Button>
  );
}
