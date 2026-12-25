// Settings → Connectors → CalDAV calendars (specs/caldav-calendar-accounts.md, row 3239). An account
// is off until the user adds it; saving contacts nothing; Sync now is the only pull; every write is
// an explicit user action. Conflicts show both copies and require a choice.
import { useState } from "react";
import type { CalDavEventView } from "@orvlet/shared/caldav";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { AccountRows, EventFields, Field, type EventDraft } from "@/settings/CalDavAccountRows.js";
import { useCalDav } from "@/hooks/useCalDav.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

interface AccountDraft {
  label: string;
  url: string;
  username: string;
  password: string;
}

const emptyAccount = (): AccountDraft => ({ label: "", url: "", username: "", password: "" });

function localInput(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function eventDraftFor(
  accountId: string,
  calendarHref: string,
  event?: CalDavEventView,
): EventDraft {
  const start = event?.start ?? Date.now() + 3_600_000;
  const end = event?.end ?? start + 3_600_000;
  return {
    accountId,
    calendarHref,
    ...(event ? { href: event.href } : {}),
    summary: event?.summary ?? "",
    description: event?.description ?? "",
    location: event?.location ?? "",
    start: event?.allDay ? new Date(start).toISOString().slice(0, 10) : localInput(start),
    end: event?.allDay ? new Date(end).toISOString().slice(0, 10) : localInput(end),
    initialStart: event?.allDay ? new Date(start).toISOString().slice(0, 10) : localInput(start),
    initialEnd: event?.allDay ? new Date(end).toISOString().slice(0, 10) : localInput(end),
    allDay: event?.allDay ?? false,
  };
}

export function CalDavSection({ isRemoteWorkspace }: { isRemoteWorkspace: boolean }) {
  const { available, state, run, refresh } = useCalDav();
  const [busy, setBusy] = useState(false);
  const [accountDraft, setAccountDraft] = useState<AccountDraft | null>(null);
  const [eventDraft, setEventDraft] = useState<EventDraft | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (!available) return null;

  const report = (message: string | undefined, ok: boolean) => {
    if (!message) return;
    setNotice(message);
    toast(message, ok ? {} : { variant: "warning" });
  };
  const execute = async (command: Parameters<typeof run>[0]) => {
    setBusy(true);
    try {
      const result = await run(command);
      report(result.message, result.ok);
      return result;
    } catch {
      report("The CalDAV action could not be completed.", false);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const saveAccount = async () => {
    if (!accountDraft) return;
    const result = await execute({
      type: "saveAccount",
      draft: { label: accountDraft.label, url: accountDraft.url, username: accountDraft.username },
      ...(accountDraft.password ? { secret: accountDraft.password } : {}),
    });
    if (result?.ok) setAccountDraft(null);
  };

  const saveEvent = async () => {
    if (!eventDraft) return;
    const start = Date.parse(eventDraft.start);
    const end = Date.parse(eventDraft.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      report("Choose a valid start and end time.", false);
      return;
    }
    const result = eventDraft.href
      ? await execute({
          type: "updateEvent",
          accountId: eventDraft.accountId,
          href: eventDraft.href,
          changes: {
            summary: eventDraft.summary,
            description: eventDraft.description,
            location: eventDraft.location,
            ...(eventDraft.start !== eventDraft.initialStart ? { start } : {}),
            ...(eventDraft.end !== eventDraft.initialEnd ? { end } : {}),
          },
        })
      : await execute({
          type: "createEvent",
          accountId: eventDraft.accountId,
          calendarHref: eventDraft.calendarHref,
          event: {
            summary: eventDraft.summary,
            description: eventDraft.description,
            location: eventDraft.location,
            start,
            end,
            allDay: false,
          },
        });
    if (result?.ok) setEventDraft(null);
  };

  return (
    <SettingsSubsection
      title="CalDAV calendars"
      description="Your own CalDAV accounts, with your own server address and password. Saving contacts nothing; Sync now reads calendars and events. Writes send an ETag precondition and never overwrite a server change: both copies are kept until you choose. This is separate from the macOS calendars in Connectors and works in local workspaces only."
    >
      <div data-testid="settings-caldav">
        {state?.problem ? (
          <p className="px-4 py-3 text-ui-sm text-destructive">{state.problem}</p>
        ) : null}
        {isRemoteWorkspace ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">
            CalDAV accounts work with local workspaces only; the current workspace is remote.
          </p>
        ) : null}
        {state && state.accounts.length === 0 && !accountDraft ? (
          <p
            className="px-4 py-3 text-ui-base text-foreground-subtle"
            data-testid="settings-caldav-empty"
          >
            No CalDAV accounts yet.
          </p>
        ) : null}
        {state?.accounts.map((view) => (
          <AccountRows
            key={view.account.id}
            view={view}
            busy={busy}
            disabled={isRemoteWorkspace}
            removing={removing}
            deleting={deleting}
            eventDraft={eventDraft}
            onRemove={() => void execute({ type: "removeAccount", accountId: view.account.id })}
            onSync={() => void execute({ type: "sync", accountId: view.account.id })}
            onStartEvent={(calendarHref) =>
              setEventDraft(eventDraftFor(view.account.id, calendarHref))
            }
            onEditEvent={(calendarHref, event) =>
              setEventDraft(eventDraftFor(view.account.id, calendarHref, event))
            }
            onDeleteEvent={(href) => setDeleting(href)}
            onConfirmDelete={(href) =>
              void execute({ type: "deleteEvent", accountId: view.account.id, href }).then(
                (result) => result?.ok && setDeleting(null),
              )
            }
            onResolve={(conflict, resolution) =>
              void execute({
                type: "resolveConflict",
                accountId: view.account.id,
                conflictId: conflict.id,
                resolution,
              })
            }
            onCancelDelete={() => setDeleting(null)}
            onAskRemove={() => setRemoving(view.account.id)}
            onCancelRemove={() => setRemoving(null)}
          />
        ))}
        {eventDraft ? (
          <div className="space-y-3 border-t border-border px-4 py-3">
            <p className="text-ui-sm font-medium text-foreground">
              {eventDraft.href ? "Edit event" : "New event"}
            </p>
            <EventFields draft={eventDraft} onChange={setEventDraft} />
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="lg"
                disabled={busy || !eventDraft.summary.trim()}
                onClick={() => void saveEvent()}
                data-testid="settings-caldav-event-save"
              >
                {eventDraft.href ? "Save event" : "Create event"}
              </Button>
              <Button type="button" size="lg" variant="outline" onClick={() => setEventDraft(null)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
        {accountDraft ? (
          <div
            className="space-y-3 border-t border-border px-4 py-3"
            data-testid="settings-caldav-account-form"
          >
            <p className="text-ui-sm font-medium text-foreground">Add CalDAV account</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Name">
                <Input
                  size="lg"
                  data-testid="settings-caldav-account-label"
                  value={accountDraft.label}
                  onChange={(event) =>
                    setAccountDraft({ ...accountDraft, label: event.currentTarget.value })
                  }
                />
              </Field>
              <Field label="Server address">
                <Input
                  size="lg"
                  data-testid="settings-caldav-account-url"
                  placeholder="https://caldav.example.com/"
                  value={accountDraft.url}
                  onChange={(event) =>
                    setAccountDraft({ ...accountDraft, url: event.currentTarget.value })
                  }
                />
              </Field>
              <Field label="User name">
                <Input
                  size="lg"
                  data-testid="settings-caldav-account-username"
                  value={accountDraft.username}
                  onChange={(event) =>
                    setAccountDraft({ ...accountDraft, username: event.currentTarget.value })
                  }
                />
              </Field>
              <Field label="Password">
                <Input
                  size="lg"
                  data-testid="settings-caldav-account-password"
                  type="password"
                  autoComplete="off"
                  value={accountDraft.password}
                  onChange={(event) =>
                    setAccountDraft({ ...accountDraft, password: event.currentTarget.value })
                  }
                />
              </Field>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="lg"
                disabled={
                  busy ||
                  !accountDraft.label.trim() ||
                  !accountDraft.url.trim() ||
                  !accountDraft.password
                }
                onClick={() => void saveAccount()}
                data-testid="settings-caldav-account-save"
              >
                Save account
              </Button>
              <Button
                type="button"
                size="lg"
                variant="outline"
                onClick={() => setAccountDraft(null)}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3">
            <Button
              type="button"
              size="lg"
              disabled={busy || Boolean(accountDraft)}
              data-testid="settings-caldav-add-account"
              onClick={() => setAccountDraft(emptyAccount())}
            >
              Add account
            </Button>
            <Button
              type="button"
              size="lg"
              variant="outline"
              disabled={busy}
              onClick={() => void refresh()}
            >
              Refresh
            </Button>
            {notice ? (
              <span
                className="text-ui-sm text-foreground-subtle"
                role="status"
                data-testid="settings-caldav-notice"
              >
                {notice}
              </span>
            ) : null}
          </div>
        )}
      </div>
    </SettingsSubsection>
  );
}
