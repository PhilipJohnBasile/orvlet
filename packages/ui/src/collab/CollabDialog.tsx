// Share this task (specs/collab.md, "Host interface", and specs/collab-coediting-multi-guest-row1247.md):
// the address and port before sharing; while sharing, the single-use invitation, the connected guests
// each with its own "Can send prompts" switch and Remove, the feed with Copy, New code and Stop
// sharing. Main owns every piece of state shown here.
import { useEffect, useState } from "react";
import {
  COLLAB_CERTIFICATE_NOTICE,
  COLLAB_DEFAULT_PORT,
  COLLAB_MAX_COMMENT_CHARS,
  COLLAB_MAX_GUESTS,
  type CollabFeedEntry,
  type CollabGuestRole,
  type CollabState,
  type RemoteControlInterfaceOption,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { useCollabStore, type CollabTaskScope } from "@/collab/collabStore.js";

const KIND_LABEL: Record<RemoteControlInterfaceOption["kind"], string> = {
  lan: "Local network",
  tailscale: "Tailscale",
  netbird: "NetBird",
  loopback: "This Mac only",
  address: "Address",
};

const FEED_LABEL = { comment: "Message", suggestion: "Suggested prompt", prompt: "Sent a prompt" } as const;

const ROLE_LABEL: Record<CollabGuestRole, string> = {
  viewer: "Viewer (reads only)",
  commenter: "Commenter (writes to the group)",
  contributor: "Contributor (can ask the AI)",
};

const ROLE_SHORT: Record<CollabGuestRole, string> = { viewer: "Viewer", commenter: "Commenter", contributor: "Contributor" };

function feedLabel(entry: CollabFeedEntry): string {
  const parts = [`${entry.guest} · ${FEED_LABEL[entry.kind]}`];
  if (entry.mentions?.includes("ai")) parts.push("asks the AI");
  if (entry.mentions?.includes("host")) parts.push("mentions you");
  return parts.join(" · ");
}

function copy(text: string, what: string) {
  void navigator.clipboard
    .writeText(text)
    .then(() => toast(`${what} copied.`))
    .catch(() => toast(`${what} could not be copied.`, { variant: "warning" }));
}

function minutesLeft(until: number): string {
  const minutes = Math.max(0, Math.ceil((until - Date.now()) / 60_000));
  return minutes <= 1 ? "less than a minute" : `${minutes} minutes`;
}

export function CollabDialog({ target }: { target: { scope: CollabTaskScope; title: string } }) {
  const platform = useOptionalPlatform();
  const state = useCollabStore((store) => store.state);
  const { closeDialog, setScope, setState, markFeedSeen } = useCollabStore.getState();
  const [address, setAddress] = useState<string | null>(null);
  const [port, setPort] = useState(String(COLLAB_DEFAULT_PORT));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const taskMemoryOn = useCollabStore((store) => store.taskMemoryOn);
  const session = state?.session ?? null;
  const sharingThis = session?.taskId === target.scope.taskId;
  const interfaces = state?.interfaces ?? [];
  const selectedAddress = address ?? interfaces[0]?.address ?? null;
  const full = (session?.guests.length ?? 0) >= COLLAB_MAX_GUESTS;

  // The host sees the feed while this dialog is open.
  const lastFeedId = session?.feed.at(-1)?.id ?? 0;
  useEffect(() => {
    if (session && sharingThis) markFeedSeen(session.sessionId, lastFeedId);
  }, [lastFeedId, markFeedSeen, session, sharingThis]);

  const copyAttachment = (attachmentId: string) => {
    void platform
      ?.getCollabAttachmentText?.(attachmentId)
      .then((text) => (text === null ? toast("That attachment is no longer available.", { variant: "warning" }) : copy(text, "Attachment")))
      .catch(() => toast("That attachment could not be read.", { variant: "warning" }));
  };

  const sendMessage = () => {
    const text = message.trim();
    if (!text) return;
    void run("Sending the message", async () => {
      const next = await platform?.postCollabHostMessage?.(text);
      setMessage("");
      return next as CollabState;
    });
  };

  const run = async (label: string, action: () => Promise<CollabState> | undefined) => {
    setBusy(true);
    try {
      const next = await action();
      if (next) setState(next);
    } catch (error) {
      logger.warn(`[collab] ${label} failed`, { error: String(error) });
      toast(`${label} failed.`, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const start = () => {
    const portNumber = Number(port);
    if (!selectedAddress || !Number.isInteger(portNumber) || portNumber < 1024 || portNumber > 65_535) {
      toast("Choose an address and a port from 1024 to 65535.", { variant: "warning" });
      return;
    }
    setScope(target.scope);
    void run("Start sharing", () =>
      platform?.startCollab?.({ taskId: target.scope.taskId, title: target.title, address: selectedAddress, port: portNumber }),
    );
  };

  return (
    <Dialog open onOpenChange={(open) => (!open ? closeDialog() : undefined)}>
      <DialogContent className="gap-4 sm:max-w-lg" data-testid="collab-dialog">
        <DialogHeader>
          <DialogTitle>Share this task</DialogTitle>
          <DialogDescription>
            Up to four people on your network can join this conversation, talk with each other, and ask the AI
            when you make them contributors. They can never answer approvals, change the mode or model, or see
            secrets.
          </DialogDescription>
        </DialogHeader>

        {state?.error ? <p className="rounded-md bg-warning/10 px-3 py-2 text-ui-sm text-foreground">{state.error}</p> : null}

        {!session ? (
          <div className="flex flex-col gap-3">
            {state?.endedReason ? <p className="text-ui-sm text-foreground-subtle">{state.endedReason}</p> : null}
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Network
              <Select value={selectedAddress ?? ""} disabled={busy || interfaces.length === 0} onValueChange={setAddress}>
                <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Network address" data-testid="collab-address">
                  <SelectValue placeholder="No usable address" />
                </SelectTrigger>
                <SelectContent>
                  {interfaces.map((option) => (
                    <SelectItem key={option.address} value={option.address}>
                      {`${KIND_LABEL[option.kind]}: ${option.address} (${option.interfaceName})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Port
              <Input
                inputMode="numeric"
                value={port}
                aria-label="Port"
                onChange={(event) => setPort(event.currentTarget.value.replace(/\D/gu, "").slice(0, 5))}
                className="max-w-32 font-mono"
              />
            </label>
          </div>
        ) : !sharingThis ? (
          <p className="text-ui-base text-foreground">
            {`Another task is being shared (${session.title || "Untitled task"}). Stop sharing it to share this one.`}
          </p>
        ) : (
          <div className="flex flex-col gap-3" data-testid="collab-session">
            <div className="rounded-md border border-border p-3">
              <div className="text-ui-sm text-foreground-subtle">Address to open</div>
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono text-ui-base" data-testid="collab-url">{session.url}</span>
                <Button variant="outline" size="sm" onClick={() => copy(session.url, "Address")}>Copy</Button>
              </div>
              {full ? (
                <p className="mt-2 text-ui-sm text-foreground-subtle" data-testid="collab-full">
                  {`The session is full (${COLLAB_MAX_GUESTS} guests). Remove a guest to invite someone else.`}
                </p>
              ) : session.pairing ? (
                <div className="mt-2">
                  <div className="text-ui-sm text-foreground-subtle">Code (single use)</div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-ui-xl tracking-widest" data-testid="collab-code">{session.pairing.code}</span>
                    <span className="text-ui-sm text-foreground-subtle">{`expires in ${minutesLeft(session.pairing.expiresAt)}`}</span>
                  </div>
                </div>
              ) : (
                <p className="mt-2 text-ui-sm text-foreground-subtle">
                  {session.guests.length > 0 ? "Each code admits one guest. Create a new code to invite another." : "The code expired. Create a new one."}
                </p>
              )}
              {session.invitation ? (
                <div className="mt-2">
                  <div className="text-ui-sm text-foreground-subtle">Invitation for another Orvlet (checks the certificate)</div>
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate font-mono text-ui-xs" data-testid="collab-invitation">{session.invitation}</span>
                    <Button variant="outline" size="sm" onClick={() => copy(session.invitation ?? "", "Invitation")}>Copy</Button>
                  </div>
                </div>
              ) : null}
              <div className="mt-2 text-ui-sm text-foreground-subtle">Certificate fingerprint (SHA-256)</div>
              <div className="font-mono text-ui-xs break-all text-foreground-subtle">{session.fingerprint}</div>
              <p className="mt-1 text-ui-sm text-foreground-subtle" data-testid="collab-certificate-notice">
                {COLLAB_CERTIFICATE_NOTICE}
              </p>
            </div>

            <div>
              <div className="text-ui-base text-foreground">{`Guests (${session.guests.length} of ${COLLAB_MAX_GUESTS})`}</div>
              <div className="text-ui-sm text-foreground-subtle">
                Roles are per guest and for this session only. The AI answers only messages that mention @AI from
                a contributor. Approvals always stay with you.
              </div>
              {taskMemoryOn && session.guests.some((guest) => guest.role === "contributor") ? (
                <div className="mt-2 flex items-center gap-2 rounded-md bg-warning/10 px-3 py-2" data-testid="collab-memory-notice">
                  <span className="min-w-0 flex-1 text-ui-sm text-foreground">
                    Your memory is on for this task. Guests cannot ask the AI until you turn it off.
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="collab-memory-off"
                    onClick={() => useCollabStore.getState().requestMemoryOff()}
                  >
                    Turn off memory for this task
                  </Button>
                </div>
              ) : null}
              {session.guests.length === 0 ? (
                <p className="mt-1 text-ui-sm text-foreground-subtlest">Nobody has joined yet.</p>
              ) : (
                <ul className="mt-2 flex flex-col gap-2" data-testid="collab-guests">
                  {session.guests.map((guest) => (
                    <li key={guest.id} className="flex items-center justify-between gap-3" data-testid="collab-guest">
                      <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">{guest.name}</span>
                      <div className="flex items-center gap-0.5" role="group" aria-label={`Role of ${guest.name}`} data-testid="collab-guest-role">
                        {(Object.keys(ROLE_LABEL) as CollabGuestRole[]).map((role) => (
                          <Button
                            key={role}
                            variant={guest.role === role ? "secondary" : "ghost"}
                            size="xs"
                            disabled={busy}
                            aria-pressed={guest.role === role}
                            aria-label={`Make ${guest.name} a ${role}`}
                            title={ROLE_LABEL[role]}
                            data-testid={`collab-role-${role}`}
                            onClick={() =>
                              void run("Changing the role", () =>
                                platform?.setCollabGuestRole
                                  ? platform.setCollabGuestRole(guest.id, role)
                                  : platform?.setCollabAllowPrompts?.(guest.id, role === "contributor"),
                              )
                            }
                          >
                            {ROLE_SHORT[role]}
                          </Button>
                        ))}
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        aria-label={`Remove ${guest.name}`}
                        onClick={() => void run("Removing the guest", () => platform?.removeCollabGuest?.(guest.id))}
                      >
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <div className="mb-1 text-ui-sm text-foreground-subtle">The group (messages, mentions and suggestions)</div>
              {session.feed.length === 0 ? (
                <p className="text-ui-sm text-foreground-subtlest">Nothing yet.</p>
              ) : (
                <ul className="flex max-h-56 flex-col gap-2 overflow-y-auto" data-testid="collab-feed">
                  {session.feed.map((entry) => (
                    <li
                      key={entry.id}
                      className={entry.mentions?.includes("host") ? "rounded-md border border-border-hover bg-surface p-2" : "rounded-md bg-surface p-2"}
                      data-testid="collab-feed-entry"
                    >
                      <div className="flex items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
                        <span>{feedLabel(entry)}</span>
                        <Button variant="ghost" size="xs" onClick={() => copy(entry.text, "Text")}>Copy</Button>
                      </div>
                      <p className="text-ui-base whitespace-pre-wrap break-words text-foreground">{entry.text}</p>
                      {entry.attachment ? (
                        <div className="mt-1 flex items-center gap-2 text-ui-sm text-foreground-subtle" data-testid="collab-feed-attachment">
                          <span className="min-w-0 flex-1 truncate">
                            {entry.attachment.available
                              ? `Attachment: ${entry.attachment.name} (${entry.attachment.chars} characters)`
                              : "Attachment no longer available"}
                          </span>
                          {entry.attachment.available ? (
                            <Button variant="ghost" size="xs" onClick={() => copyAttachment(entry.attachment?.id ?? "")}>Copy</Button>
                          ) : null}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
              {platform?.postCollabHostMessage ? (
                <div className="mt-2 flex items-end gap-2">
                  <Textarea
                    value={message}
                    maxLength={COLLAB_MAX_COMMENT_CHARS}
                    aria-label="Message the group"
                    placeholder="Message the group (mention someone with @name)"
                    className="min-h-12 flex-1"
                    data-testid="collab-host-message"
                    onChange={(event) => setMessage(event.currentTarget.value)}
                  />
                  <Button variant="outline" disabled={busy || !message.trim()} onClick={sendMessage} data-testid="collab-host-send">
                    Send
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        )}

        <DialogFooter>
          {!session ? (
            <Button disabled={busy || !selectedAddress || !platform?.startCollab} onClick={start} data-testid="collab-start">
              {state?.starting ? "Starting…" : "Start sharing"}
            </Button>
          ) : (
            <>
              {sharingThis && !full ? (
                <Button variant="outline" disabled={busy} onClick={() => void run("Creating a new code", () => platform?.renewCollabCode?.())}>
                  New code
                </Button>
              ) : null}
              <Button
                variant="destructive"
                disabled={busy}
                data-testid="collab-stop"
                onClick={() => void run("Stop sharing", () => platform?.stopCollab?.())}
              >
                Stop sharing
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
