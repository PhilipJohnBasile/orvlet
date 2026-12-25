// Join a shared conversation (specs/collab-group-conversation-row1477.md, "Invitation with a pinned
// fingerprint"): this Orvlet joins another host's conversation as a guest. Main's peer client pins the
// host's certificate to the invitation and owns the connection; this dialog shows the redacted
// conversation and the people thread, and posts messages (with @mentions and one text attachment).
// Everything shown comes from another computer and is rendered as text.
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import {
  COLLAB_ATTACHMENT_MEDIA_TYPES,
  COLLAB_MAX_ATTACHMENT_CHARS,
  COLLAB_MAX_COMMENT_CHARS,
  type CollabAttachment,
  type CollabPeerState,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

interface CollabPeerStore {
  open: boolean;
  state: CollabPeerState | null;
  setOpen(open: boolean): void;
  setState(state: CollabPeerState): void;
}

export const useCollabPeerStore = create<CollabPeerStore>((set) => ({
  open: false,
  state: null,
  setOpen: (open) => set({ open }),
  setState: (state) => set({ state }),
}));

const ROLE_TEXT = {
  viewer: "You are a viewer: you can read this conversation.",
  commenter: "You can write to the group. The host has not made you a contributor, so the AI does not answer you.",
  contributor: "You are a contributor: mention @AI to ask the AI.",
} as const;

function mediaTypeOf(name: string): CollabAttachment["mediaType"] | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".txt") || lower.endsWith(".log") || !lower.includes(".")) return "text/plain";
  return null;
}

/** Mounted once per window: mirrors the join's state and renders the dialog when open. */
export function CollabPeerHost() {
  const platform = useOptionalPlatform();
  const open = useCollabPeerStore((store) => store.open);
  useEffect(() => {
    if (!platform?.getCollabPeerState) return;
    let disposed = false;
    void platform
      .getCollabPeerState()
      .then((state) => {
        if (!disposed) useCollabPeerStore.getState().setState(state);
      })
      .catch((error: unknown) => logger.warn("[collab-peer] state read failed", error));
    const dispose = platform.onCollabPeerStateChanged?.((state) => useCollabPeerStore.getState().setState(state));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);
  return open ? <CollabPeerDialog /> : null;
}

function CollabPeerDialog() {
  const platform = useOptionalPlatform();
  const state = useCollabPeerStore((store) => store.state);
  const [invitation, setInvitation] = useState("");
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [attachment, setAttachment] = useState<CollabAttachment | null>(null);
  const [viewedAttachments, setViewedAttachments] = useState<Record<string, CollabAttachment | "loading" | "unavailable">>({});
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const joined = state?.status === "joined";
  const view = joined ? state.view : null;

  const join = () => {
    if (!invitation.trim() || !platform?.joinCollabPeer) return;
    setBusy(true);
    void platform
      .joinCollabPeer(invitation.trim(), name.trim() || undefined)
      .then((next) => useCollabPeerStore.getState().setState(next))
      .catch((error: unknown) => {
        logger.warn("[collab-peer] join failed", { error: String(error) });
        toast("Joining failed.", { variant: "warning" });
      })
      .finally(() => setBusy(false));
  };

  const pickFile = (file: File | undefined) => {
    if (!file) return;
    const mediaType = mediaTypeOf(file.name);
    if (!mediaType || !COLLAB_ATTACHMENT_MEDIA_TYPES.includes(mediaType)) {
      setStatus("Attach a text file (.txt, .md, .csv or .json).");
      return;
    }
    void file.text().then((content) => {
      if (!content || content.length > COLLAB_MAX_ATTACHMENT_CHARS) {
        setStatus(`Attach a text file of at most ${COLLAB_MAX_ATTACHMENT_CHARS.toLocaleString("en-US")} characters.`);
        return;
      }
      setStatus("");
      setAttachment({ name: file.name.slice(0, 120), mediaType, text: content });
    });
  };

  const send = () => {
    if (!text.trim() || !platform?.postCollabPeerMessage) return;
    setBusy(true);
    setStatus("Sending…");
    void platform
      .postCollabPeerMessage(text.trim(), attachment ?? undefined)
      .then((result) => {
        if (!result.ok) {
          setStatus(result.error ?? "The message was not sent.");
          return;
        }
        setText("");
        setAttachment(null);
        if (fileInput.current) fileInput.current.value = "";
        setStatus(result.ai ? (result.ai.outcome === "done" ? "The AI is answering." : (result.ai.message ?? "The AI did not take it.")) : "");
      })
      .catch(() => setStatus("The message was not sent."))
      .finally(() => setBusy(false));
  };

  const leave = () => {
    void platform?.leaveCollabPeer?.().then((next) => useCollabPeerStore.getState().setState(next));
  };

  const toggleAttachment = (attachmentId: string) => {
    if (viewedAttachments[attachmentId]) {
      setViewedAttachments((prev) => {
        const next = { ...prev };
        delete next[attachmentId];
        return next;
      });
      return;
    }
    if (!platform?.getCollabPeerAttachment) return;
    setViewedAttachments((prev) => ({ ...prev, [attachmentId]: "loading" }));
    void platform
      .getCollabPeerAttachment(attachmentId)
      .then((loaded) => {
        setViewedAttachments((prev) => ({ ...prev, [attachmentId]: loaded ?? "unavailable" }));
      })
      .catch(() => {
        setViewedAttachments((prev) => ({ ...prev, [attachmentId]: "unavailable" }));
      });
  };

  return (
    <Dialog open onOpenChange={(open) => (!open ? useCollabPeerStore.getState().setOpen(false) : undefined)}>
      <DialogContent className="gap-4 sm:max-w-xl" data-testid="collab-peer-dialog">
        <DialogHeader>
          <DialogTitle>{view?.task?.title || "Join a shared conversation"}</DialogTitle>
          <DialogDescription>
            {joined
              ? `Shared from ${state.host ?? "another Mac"}. You are ${state.guest?.name ?? "a guest"}.`
              : "Paste the invitation the host copied in Orvlet. Orvlet checks the host's certificate against it before sending the code."}
          </DialogDescription>
        </DialogHeader>

        {!joined ? (
          <div className="flex flex-col gap-3">
            {state?.error ? (
              <p className="rounded-md bg-warning/10 px-3 py-2 text-ui-sm text-foreground" data-testid="collab-peer-error">{state.error}</p>
            ) : null}
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Invitation
              <Input value={invitation} onChange={(event) => setInvitation(event.currentTarget.value)} placeholder="https://…#fp=…&code=…" className="font-mono" data-testid="collab-peer-invitation" />
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Your name
              <Input value={name} maxLength={40} onChange={(event) => setName(event.currentTarget.value)} data-testid="collab-peer-name" />
            </label>
          </div>
        ) : (
          <div className="flex min-h-0 flex-col gap-3">
            <p className="text-ui-sm text-foreground-subtle" data-testid="collab-peer-role">{view ? ROLE_TEXT[view.role] : "Waiting for the host…"}</p>
            {view?.task?.waitingForHost ? <p className="text-ui-sm text-foreground-subtle">Waiting for the host.</p> : null}
            <ol className="flex max-h-64 flex-col gap-2 overflow-y-auto" data-testid="collab-peer-transcript">
              {(view?.task?.items ?? []).map((item) => (
                <li key={`${item.kind}-${item.id}`} className={item.kind === "user" ? "self-end rounded-md bg-surface p-2" : "p-1"}>
                  <p className="text-ui-base whitespace-pre-wrap break-words text-foreground">
                    {item.kind === "tool" ? `${item.tool}${item.subject ? ` ${item.subject}` : ""} · ${item.status}` : item.text}
                  </p>
                </li>
              ))}
            </ol>
            <div className="text-ui-sm text-foreground-subtle">The group</div>
            <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto" data-testid="collab-peer-feed">
              {(view?.feed ?? []).map((entry) => (
                <li
                  key={entry.id}
                  className={entry.mentions?.includes(view?.you ?? "") ? "rounded-md border border-border-hover p-1" : "p-1"}
                >
                  <span className="text-ui-sm text-foreground-subtle">{`${entry.guest}: `}</span>
                  <span className="text-ui-base whitespace-pre-wrap break-words text-foreground">{entry.text}</span>
                  {entry.attachment ? (
                    entry.attachment.available && platform?.getCollabPeerAttachment ? (
                      <>
                        <Button
                          type="button"
                          size="xs"
                          variant="link"
                          className="ml-1 h-auto px-0 text-ui-sm"
                          data-testid={`collab-peer-attachment-${entry.attachment.id}`}
                          onClick={() => toggleAttachment(entry.attachment!.id)}
                        >
                          {viewedAttachments[entry.attachment.id]
                            ? `Hide ${entry.attachment.name}`
                            : `View ${entry.attachment.name}`}
                        </Button>
                        {viewedAttachments[entry.attachment.id] ? (
                          <div className="mt-1 rounded-md border border-border bg-surface p-2 text-ui-xs" data-testid={`collab-peer-attachment-content-${entry.attachment.id}`}>
                            {viewedAttachments[entry.attachment.id] === "loading" ? (
                              <span className="text-foreground-subtle">Loading attachment…</span>
                            ) : viewedAttachments[entry.attachment.id] === "unavailable" ? (
                              <span className="text-foreground-subtle">Attachment is no longer available.</span>
                            ) : (
                              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-foreground">
                                {(viewedAttachments[entry.attachment.id] as CollabAttachment).text}
                              </pre>
                            )}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <span className="ml-1 text-ui-sm text-foreground-subtle">
                        {entry.attachment.available ? `(attached ${entry.attachment.name})` : "(attachment no longer available)"}
                      </span>
                    )
                  ) : null}
                </li>
              ))}
            </ul>
            {view && view.role !== "viewer" ? (
              <div className="flex flex-col gap-2">
                <Textarea
                  value={text}
                  maxLength={COLLAB_MAX_COMMENT_CHARS}
                  aria-label="Message the group"
                  placeholder={view.role === "contributor" ? "Message the group; mention @AI to ask the AI" : "Message the group"}
                  onChange={(event) => setText(event.currentTarget.value)}
                  data-testid="collab-peer-message"
                />
                <div className="flex items-center gap-2">
                  <input
                    ref={fileInput}
                    type="file"
                    accept=".txt,.md,.markdown,.csv,.json,.log,text/plain,text/markdown,text/csv,application/json"
                    aria-label="Attach a text file"
                    className="min-w-0 flex-1 text-ui-sm"
                    onChange={(event) => pickFile(event.currentTarget.files?.[0])}
                  />
                  <Button disabled={busy || !text.trim()} onClick={send} data-testid="collab-peer-send">Send</Button>
                </div>
              </div>
            ) : null}
            {status ? <p className="text-ui-sm text-foreground-subtle" role="status" data-testid="collab-peer-status">{status}</p> : null}
          </div>
        )}

        <DialogFooter>
          {joined ? (
            <Button variant="outline" onClick={leave} data-testid="collab-peer-leave">Leave</Button>
          ) : (
            <Button disabled={busy || !invitation.trim() || !platform?.joinCollabPeer} onClick={join} data-testid="collab-peer-join">
              {state?.status === "joining" ? "Joining…" : "Join"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
