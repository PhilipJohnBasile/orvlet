// Settings → Privacy & network → Trusted contact (specs/trusted-contact.md, parity row 1514).
// The user names one person, sends them an invitation themselves, records that they agreed, and
// can then have Orvlet prepare a short check-in message that the user reviews and sends from their
// own Mail or Messages. Orvlet never sends anything and the agent never sees the contact.
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { usePresentationRedactor } from "@/lib/presentationMode.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import {
  normalizeTrustedContactAddress,
  TRUSTED_CONTACT_BODY_MAX,
  TRUSTED_CONTACT_NAME_MAX,
  TRUSTED_CONTACT_SUBJECT_MAX,
  trustedContactCheckInText,
  trustedContactInvitationText,
  type TrustedContact,
  type TrustedContactChannel,
  type TrustedContactPurpose,
} from "@orvlet/shared/trusted-contact";

function dateText(ms: number | undefined): string {
  return ms ? new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";
}

function statusText(contact: TrustedContact): string {
  switch (contact.status) {
    case "added":
      return `Not invited yet. Prepare an invitation and send it to ${contact.name} yourself.`;
    case "invited":
      return `Invitation prepared on ${dateText(contact.invitedAt)}. When ${contact.name} tells you they agree, choose ${contact.name} agreed.`;
    case "accepted":
      return `${contact.name} agreed on ${dateText(contact.acceptedAt)}.${contact.lastCheckInAt ? ` Last check-in prepared on ${dateText(contact.lastCheckInAt)}.` : ""}`;
  }
}

function AddContactForm({ onSave, onCancel }: { onSave: (contact: TrustedContact) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [channel, setChannel] = useState<TrustedContactChannel>("email");
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Enter their name.");
      return;
    }
    const normalized = normalizeTrustedContactAddress(channel, address);
    if ("error" in normalized) {
      setError(normalized.error);
      return;
    }
    setError(null);
    await onSave({ name: trimmedName, channel, address: normalized.address, status: "added", addedAt: Date.now() });
  };
  return (
    <div className="flex flex-col gap-3 border-t border-border px-4 py-3" data-testid="settings-trusted-contact-form">
      <label className="flex flex-col gap-1 text-ui-base text-foreground">
        Name
        <Input aria-label="Trusted contact name" data-testid="settings-trusted-contact-name" maxLength={TRUSTED_CONTACT_NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-ui-base text-foreground">
        How you reach them
        <Select value={channel} onValueChange={(value) => setChannel(value as TrustedContactChannel)}>
          <SelectTrigger aria-label="How you reach them" data-testid="settings-trusted-contact-channel">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="email">Email (Mail)</SelectItem>
            <SelectItem value="messages">Messages</SelectItem>
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1 text-ui-base text-foreground">
        {channel === "email" ? "Email address" : "Phone number or iMessage email address"}
        <Input aria-label="Trusted contact address" data-testid="settings-trusted-contact-address" value={address} onChange={(event) => setAddress(event.target.value)} />
      </label>
      {error ? (
        <div role="alert" className="text-ui-base text-destructive" data-testid="settings-trusted-contact-form-error">
          {error}
        </div>
      ) : null}
      <div className="flex gap-2">
        <Button data-testid="settings-trusted-contact-save" onClick={() => void submit()}>
          Save trusted contact
        </Button>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function DraftDialog({
  contact,
  purpose,
  onClose,
  onOpened,
}: {
  contact: TrustedContact;
  purpose: TrustedContactPurpose;
  onClose: () => void;
  onOpened: (purpose: TrustedContactPurpose) => Promise<void>;
}) {
  const platform = useOptionalPlatform();
  const initial = purpose === "invitation" ? trustedContactInvitationText(contact.name) : trustedContactCheckInText(contact.name);
  const [subject, setSubject] = useState(initial.subject);
  const [body, setBody] = useState(initial.body);
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const app = contact.channel === "email" ? "Mail" : "Messages";
  const open = async () => {
    if (!platform?.prepareTrustedContactDraft || !reviewed || !body.trim()) return;
    setBusy(true);
    try {
      const answer = await platform.prepareTrustedContactDraft({
        purpose,
        body: body.trim(),
        reviewed: true,
        ...(contact.channel === "email" ? { subject: subject.trim() } : {}),
      });
      if (!answer.opened) {
        setResult({ ok: false, text: answer.error ?? `${app} could not be opened.` });
        return;
      }
      await onOpened(purpose);
      setResult({
        ok: true,
        text:
          contact.channel === "email"
            ? `A draft to ${contact.name} is open in Mail. Review it there and send it yourself; Orvlet has not sent anything.`
            : `Messages is open with a new message to ${contact.name}, and the text is copied. Paste it, review it and send it yourself; Orvlet has not sent anything.`,
      });
    } catch (error) {
      logger.warn("[trusted-contact] could not prepare the draft", { error: String(error) });
      setResult({ ok: false, text: `${app} could not be opened.` });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent data-testid="settings-trusted-contact-draft-dialog" className="w-[min(520px,calc(100vw-2rem))] max-w-none">
        <DialogTitle className="text-ui-lg font-medium text-foreground">
          {purpose === "invitation" ? `Invite ${contact.name}` : `Check-in message to ${contact.name}`}
        </DialogTitle>
        <DialogDescription className="text-ui-base text-foreground-subtle">
          {purpose === "invitation"
            ? `Ask ${contact.name} whether they agree to be your trusted contact. Edit the message as you like; you send it yourself.`
            : `A short message asking ${contact.name} to check in. It contains only what you see here, nothing from your conversations. Edit it as you like; you send it yourself.`}
        </DialogDescription>
        {purpose === "check-in" ? (
          <p className="text-ui-base text-foreground-subtle" data-testid="settings-trusted-contact-emergency">
            If you are in immediate danger, call your local emergency number. Orvlet does not contact anyone for you.
          </p>
        ) : null}
        {contact.channel === "email" ? (
          <label className="flex flex-col gap-1 text-ui-base text-foreground">
            Subject
            <Input aria-label="Subject" data-testid="settings-trusted-contact-subject" maxLength={TRUSTED_CONTACT_SUBJECT_MAX} value={subject} onChange={(event) => setSubject(event.target.value)} />
          </label>
        ) : null}
        <label className="flex flex-col gap-1 text-ui-base text-foreground">
          Message
          <Textarea aria-label="Message" data-testid="settings-trusted-contact-body" rows={7} maxLength={TRUSTED_CONTACT_BODY_MAX} value={body} onChange={(event) => setBody(event.target.value)} />
        </label>
        <label className="flex items-center gap-2 text-ui-base text-foreground">
          <Checkbox data-testid="settings-trusted-contact-reviewed" checked={reviewed} onCheckedChange={(value) => setReviewed(value === true)} aria-label="I reviewed this message and will send it myself" />
          I reviewed this message and will send it myself from {app}.
        </label>
        {result ? (
          <div role={result.ok ? "status" : "alert"} data-testid="settings-trusted-contact-draft-result" className={result.ok ? "text-ui-base text-foreground" : "text-ui-base text-destructive"}>
            {result.text}
          </div>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {result?.ok ? "Done" : "Cancel"}
          </Button>
          {result?.ok ? null : (
            <Button data-testid="settings-trusted-contact-open-draft" disabled={!reviewed || busy || !body.trim() || !platform?.prepareTrustedContactDraft} onClick={() => void open()}>
              Open in {app}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ConfirmDialog({ title, description, confirm, testId, onConfirm, onClose }: { title: string; description: string; confirm: string; testId: string; onConfirm: () => Promise<void>; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent data-testid={testId} className="w-[min(440px,calc(100vw-2rem))] max-w-none">
        <DialogTitle className="text-ui-lg font-medium text-foreground">{title}</DialogTitle>
        <DialogDescription className="text-ui-base text-foreground-subtle">{description}</DialogDescription>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            data-testid={`${testId}-confirm`}
            onClick={() => {
              void onConfirm().then(onClose);
            }}
          >
            {confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TrustedContactSettingsGroup() {
  const redact = usePresentationRedactor();
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<TrustedContactPurpose | null>(null);
  const [confirming, setConfirming] = useState<"accept" | "remove" | null>(null);
  if (!platform?.prepareTrustedContactDraft) return null;
  const contact = settings?.trustedContact ?? null;

  const save = async (next: TrustedContact | null, failure: string) => {
    try {
      await update({ trustedContact: next });
    } catch (error) {
      logger.warn("[trusted-contact] could not save the setting", { error: String(error) });
      toast(failure, { variant: "warning" });
    }
  };

  return (
    <SettingsSubsection
      title="Trusted contact"
      description="Optionally name one person you trust. After they agree, Orvlet can prepare a short check-in message that you review and send yourself from Mail or Messages. Orvlet never sends messages, never contacts them on its own and never shares your conversations; the agent does not see this contact. Stored on this Mac only."
    >
      {contact ? (
        <>
          <SettingsRow
            label={`${contact.name} · ${contact.channel === "email" ? "Mail" : "Messages"} · ${redact(contact.address, { emails: [contact.address] })}`}
            description={<span data-testid="settings-trusted-contact-status" data-status={contact.status}>{statusText(contact)}</span>}
            controlLayout="stacked"
            control={
              <div className="flex flex-wrap gap-2">
                {contact.status === "accepted" ? (
                  <Button data-testid="settings-trusted-contact-check-in" onClick={() => setDraft("check-in")}>
                    Prepare check-in…
                  </Button>
                ) : (
                  <>
                    <Button data-testid="settings-trusted-contact-invite" onClick={() => setDraft("invitation")}>
                      Prepare invitation…
                    </Button>
                    <Button variant="outline" data-testid="settings-trusted-contact-accept" onClick={() => setConfirming("accept")}>
                      {contact.name} agreed…
                    </Button>
                  </>
                )}
                <Button variant="outline" data-testid="settings-trusted-contact-remove" onClick={() => setConfirming("remove")}>
                  Remove…
                </Button>
              </div>
            }
          />
          {draft ? (
            <DraftDialog
              contact={contact}
              purpose={draft}
              onClose={() => setDraft(null)}
              onOpened={async (purpose) => {
                const now = Date.now();
                await save(
                  purpose === "invitation" ? { ...contact, status: contact.status === "accepted" ? "accepted" : "invited", invitedAt: now } : { ...contact, lastCheckInAt: now },
                  "The trusted contact could not be updated.",
                );
              }}
            />
          ) : null}
          {confirming === "accept" ? (
            <ConfirmDialog
              testId="settings-trusted-contact-accept-dialog"
              title={`Did ${contact.name} agree?`}
              description={`Only confirm after ${contact.name} told you that they agree to be your trusted contact. Orvlet cannot check this for you.`}
              confirm={`${contact.name} agreed`}
              onClose={() => setConfirming(null)}
              onConfirm={() => save({ ...contact, status: "accepted", acceptedAt: Date.now() }, "The trusted contact could not be updated.")}
            />
          ) : null}
          {confirming === "remove" ? (
            <ConfirmDialog
              testId="settings-trusted-contact-remove-dialog"
              title={`Remove ${contact.name}?`}
              description={`Orvlet forgets ${contact.name}'s name and address and can no longer prepare check-ins. Nothing is sent to them; tell them yourself if you like.`}
              confirm="Remove"
              onClose={() => setConfirming(null)}
              onConfirm={() => save(null, "The trusted contact could not be removed.")}
            />
          ) : null}
        </>
      ) : adding ? (
        <AddContactForm
          onCancel={() => setAdding(false)}
          onSave={async (next) => {
            await save(next, "The trusted contact could not be saved.");
            setAdding(false);
          }}
        />
      ) : (
        <SettingsRow
          label="No trusted contact"
          description="Nobody is set up. You can add one person and remove them at any time."
          control={
            <Button data-testid="settings-trusted-contact-add" onClick={() => setAdding(true)}>
              Add trusted contact…
            </Button>
          }
        />
      )}
    </SettingsSubsection>
  );
}
