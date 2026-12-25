// CalDAV account, conflict and event rows in Settings (specs/caldav-calendar-accounts.md, row 3239).
// Every network action here is an explicit user command; the section owns busy/confirmation state.
import { useState, type ReactNode } from "react";
import type { CalDavAccountView, CalDavConflictView, CalDavEventView } from "@orvlet/shared/caldav";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";

export interface EventDraft {
  accountId: string;
  calendarHref: string;
  href?: string;
  summary: string;
  description: string;
  location: string;
  start: string;
  end: string;
  initialStart: string;
  initialEnd: string;
  allDay: boolean;
}

function when(ms: number, allDay = false): string {
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", ...(allDay ? { timeZone: "UTC" } : { timeStyle: "short" as const }) }).format(
      ms,
    );
  } catch {
    return new Date(ms).toLocaleString();
  }
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <Label className="text-ui-sm">{label}</Label>
      {children}
    </label>
  );
}

export function EventFields({
  draft,
  onChange,
}: {
  draft: EventDraft;
  onChange: (draft: EventDraft) => void;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Title">
        <Input
          size="lg"
          value={draft.summary}
          onChange={(event) => onChange({ ...draft, summary: event.currentTarget.value })}
        />
      </Field>
      <Field label="Location">
        <Input
          size="lg"
          value={draft.location}
          onChange={(event) => onChange({ ...draft, location: event.currentTarget.value })}
        />
      </Field>
      <Field label="Starts">
        <Input
          size="lg"
          type={draft.allDay ? "date" : "datetime-local"}
          value={draft.start}
          onChange={(event) => onChange({ ...draft, start: event.currentTarget.value })}
        />
      </Field>
      <Field label="Ends">
        <Input
          size="lg"
          type={draft.allDay ? "date" : "datetime-local"}
          value={draft.end}
          onChange={(event) => onChange({ ...draft, end: event.currentTarget.value })}
        />
      </Field>
      <div className="sm:col-span-2">
        <Field label="Notes">
          <Textarea
            value={draft.description}
            rows={2}
            onChange={(event) => onChange({ ...draft, description: event.currentTarget.value })}
          />
        </Field>
      </div>
    </div>
  );
}

export function AccountRows(props: {
  view: CalDavAccountView;
  busy: boolean;
  disabled: boolean;
  removing: string | null;
  deleting: string | null;
  eventDraft: EventDraft | null;
  onRemove: () => void;
  onSync: () => void;
  onStartEvent: (calendarHref: string) => void;
  onEditEvent: (calendarHref: string, event: CalDavEventView) => void;
  onDeleteEvent: (href: string) => void;
  onConfirmDelete: (href: string) => void;
  onResolve: (conflict: CalDavConflictView, resolution: "keepLocal" | "keepRemote") => void;
  onCancelDelete: () => void;
  onAskRemove: () => void;
  onCancelRemove: () => void;
}) {
  const { view } = props;
  const [calendar, setCalendar] = useState(view.calendars[0]?.href ?? "");
  const selected = view.calendars.some((item) => item.href === calendar)
    ? calendar
    : (view.calendars[0]?.href ?? "");
  return (
    <div data-testid={`settings-caldav-account-${view.account.id}`}>
      <SettingsRow
        label={
          <span className="flex flex-wrap items-center gap-2">
            <StatusDot tone={view.lastError ? "red" : view.syncedAt ? "green" : "muted"} />
            <span>{view.account.label}</span>
            <span className="text-ui-sm font-normal text-foreground-subtle">
              {view.syncedAt ? `Synced ${when(view.syncedAt)}` : "Not synced yet"}
            </span>
          </span>
        }
        description={
          <span className="block space-y-1">
            <span className="block break-all">{view.account.url}</span>
            <span className="block">
              {view.calendars.length} calendar{view.calendars.length === 1 ? "" : "s"} ·{" "}
              {view.events.length} event{view.events.length === 1 ? "" : "s"}
              {view.eventsTruncated ? " (first 1,000 shown)" : ""}
            </span>
            {view.lastError ? (
              <span className="block text-destructive">{view.lastError}</span>
            ) : null}
            {view.lastErrors.map((error, index) => (
              <span
                key={`${error.calendarHref ?? "account"}-${index}`}
                className="block text-destructive"
              >
                {error.message}
              </span>
            ))}
          </span>
        }
        controlLayout="stacked"
        control={
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="lg"
              variant="outline"
              disabled={props.busy || props.disabled}
              onClick={props.onSync}
              data-testid={`settings-caldav-sync-${view.account.id}`}
            >
              Sync now
            </Button>
            {view.calendars.length > 0 ? (
              <Button
                type="button"
                size="lg"
                disabled={props.busy || props.disabled}
                onClick={() => props.onStartEvent(selected)}
                data-testid={`settings-caldav-new-event-${view.account.id}`}
              >
                New event
              </Button>
            ) : null}
            {props.removing === view.account.id ? (
              <>
                <Button
                  type="button"
                  size="lg"
                  variant="destructive"
                  disabled={props.busy}
                  onClick={props.onRemove}
                >
                  Remove account, cache and password
                </Button>
                <Button type="button" size="lg" variant="outline" onClick={props.onCancelRemove}>
                  Keep
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="lg"
                variant="outline"
                disabled={props.busy}
                onClick={props.onAskRemove}
              >
                Remove
              </Button>
            )}
          </div>
        }
      />
      {view.calendars.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
          <span className="text-ui-sm text-foreground-subtle">New event goes to</span>
          <Select value={selected} onValueChange={setCalendar}>
            <SelectTrigger size="sm" aria-label="Calendar for a new event">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {view.calendars.map((item) => (
                <SelectItem key={item.href} value={item.href}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      {view.conflicts.map((conflict) => (
        <div
          key={conflict.id}
          className="space-y-2 border-t border-border bg-destructive/5 px-4 py-3"
          data-testid={`settings-caldav-conflict-${conflict.id}`}
        >
          <p className="text-ui-sm font-medium text-foreground">
            This event changed on the server. Both copies are kept.
          </p>
          <p className="text-ui-sm text-foreground-subtle">
            Your copy: {conflict.local?.summary || "(deleted locally)"} ·{" "}
            {conflict.local ? when(conflict.local.start, conflict.local.allDay) : "—"}
          </p>
          <p className="text-ui-sm text-foreground-subtle">
            Server copy: {conflict.remote?.summary || "(deleted on the server)"} ·{" "}
            {conflict.remote ? when(conflict.remote.start, conflict.remote.allDay) : "—"}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="lg"
              disabled={props.busy || props.disabled}
              onClick={() => props.onResolve(conflict, "keepLocal")}
            >
              Keep mine
            </Button>
            <Button
              type="button"
              size="lg"
              variant="outline"
              disabled={props.busy || props.disabled}
              onClick={() => props.onResolve(conflict, "keepRemote")}
            >
              Keep server
            </Button>
          </div>
        </div>
      ))}
      {view.events.slice(0, 30).map((event) => (
        <div
          key={event.href}
          className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2"
          data-testid={`settings-caldav-event-${event.uid}`}
        >
          <div className="min-w-0">
            <p className="truncate text-ui-sm text-foreground">{event.summary || "(no title)"}</p>
            <p className="text-ui-xs text-foreground-subtle">
              {when(event.start, event.allDay)} – {when(event.end, event.allDay)}
            </p>
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={props.busy || props.disabled}
              onClick={() => props.onEditEvent(event.calendarHref, event)}
            >
              Edit
            </Button>
            {props.deleting === event.href ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={props.busy || props.disabled}
                  onClick={() => props.onConfirmDelete(event.href)}
                >
                  Delete on server
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={props.onCancelDelete}>
                  Keep
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={props.busy || props.disabled}
                onClick={() => props.onDeleteEvent(event.href)}
              >
                Delete
              </Button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
