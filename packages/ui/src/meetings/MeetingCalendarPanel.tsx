import { useState } from "react";
import { CalendarDays, RefreshCw, Settings2, ExternalLink } from "lucide-react";
import { meetingCalendarEventKey, meetingCalendarTime, meetingJoinUrl } from "@orvlet/shared/meetings";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { useMeetings } from "./useMeetings.js";

export function MeetingCalendarPanel({ meetings, onOpenNotes }: { meetings: ReturnType<typeof useMeetings>; onOpenNotes: () => void }) {
  const [recent, setRecent] = useState(false);
  const [selectionDraft, setSelectionDraft] = useState<string[] | null>(null);
  const { calendar, calendarSettings: settings, calendarError } = meetings;
  const locked = meetings.busy || meetings.recording || meetings.summarizing;
  const selectedIds = selectionDraft ?? settings?.calendarIds ?? [];
  const accounts = () => void meetings.platform?.openCalendarAccounts?.().catch(() => toast("Internet Accounts could not be opened. Open System Settings → Internet Accounts."));
  const missing = settings?.calendarIds.filter((id) => calendar && !calendar.calendars.some((item) => item.id === id)) ?? [];
  const events = calendar?.events.filter((event) => recent ? event.end < Date.now() : event.end >= Date.now()) ?? [];
  return <section aria-label="Meeting calendar" className="space-y-5">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="mr-auto flex items-center gap-2 text-ui-heading font-semibold"><CalendarDays className="size-5" />Calendar</h2>
      <Button variant="ghost" disabled={!meetings.platform?.openCalendarAccounts} onClick={accounts}><Settings2 />Manage accounts</Button>
      {settings?.enabled ? <Button variant="outline" disabled={locked || selectionDraft !== null} onClick={() => void meetings.refreshCalendar()}><RefreshCw />Refresh</Button> : null}
    </div>
    {!settings?.enabled ? <div className="space-y-4 rounded-xl border border-border p-5">
      <h3 className="text-ui-base font-semibold">Bring your meetings together</h3>
      <p className="text-ui-base text-muted-foreground">Connect Google Calendar, Outlook / Exchange, iCloud and other calendars through the accounts on your Mac. See events here and open private notes for each meeting.</p>
      <p className="text-ui-caption text-muted-foreground">Add the account in System Settings → Internet Accounts and turn on Calendars. Accounts only in the Outlook app need to be added there too. Then allow Orvlet to read calendars and choose which ones to show.</p>
      <Button disabled={locked || !meetings.available || !meetings.platform?.requestAppleConnectorAccess} onClick={() => void meetings.connectCalendars()}>Connect calendars</Button>
      <p className="text-ui-caption text-muted-foreground">This connection reads events. Your notes and recordings stay private, and invitations are not changed.</p>
    </div> : <>
      <details open={!settings.calendarIds.length} className="rounded-xl border border-border p-4">
        <summary className="cursor-pointer text-ui-base font-medium">Choose calendars · {settings.calendarIds.length} selected</summary>
        <div className="mt-3 max-h-52 space-y-2 overflow-y-auto">
          {calendar?.calendars.map((item) => <label key={item.id} className="flex items-start gap-2 text-ui-base">
            <input type="checkbox" aria-label={`${item.title} (${item.sourceName})`} disabled={locked || (!selectedIds.includes(item.id) && selectedIds.length >= 64)} checked={selectedIds.includes(item.id)} onChange={(event) => setSelectionDraft(event.target.checked ? [...selectedIds, item.id] : selectedIds.filter((id) => id !== item.id))} className="mt-1" />
            <span className="min-w-0"><span className="block break-words">{item.title}</span><span className="text-ui-caption text-muted-foreground">{item.sourceName}{item.sourceType === "exchange" ? " · Outlook / Exchange" : item.sourceType === "subscription" ? " · Subscription" : ""}</span></span>
          </label>)}
          {calendar && !calendar.calendars.length ? <p className="text-ui-base text-muted-foreground">No calendars are available yet. Add an account on your Mac, allow time for Calendar to sync, then refresh.</p> : null}
          {missing.length ? <p role="status" className="text-ui-caption text-warning">{missing.length} selected calendar(s) are unavailable. Saved notes are kept. <button className="underline" disabled={locked} onClick={() => void meetings.setCalendarSelection(settings.calendarIds.filter((id) => !missing.includes(id)))}>Remove unavailable selections</button></p> : null}
        </div>
        {selectionDraft !== null ? <div className="mt-3 flex gap-2"><Button disabled={locked} onClick={() => void meetings.setCalendarSelection(selectionDraft).then((saved) => { if (saved) setSelectionDraft(null); })}>Save calendar selection</Button><Button variant="ghost" disabled={locked} onClick={() => setSelectionDraft(null)}>Cancel</Button></div> : null}
      </details>
      <div className="flex flex-wrap items-center gap-2 text-ui-caption text-muted-foreground">
        <Button size="sm" variant={recent ? "ghost" : "secondary"} aria-pressed={!recent} onClick={() => setRecent(false)}>Upcoming</Button>
        <Button size="sm" variant={recent ? "secondary" : "ghost"} aria-pressed={recent} onClick={() => setRecent(true)}>Past 7 days</Button>
        <span className="ml-auto">{calendar ? `${calendarError ? "Last successful refresh" : "Updated"} ${new Date(calendar.fetchedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "Waiting for a refresh"}</span>
      </div>
      {calendar?.truncated ? <p role="status" className="text-ui-caption text-warning">Showing at most 500 events. Select fewer calendars to see a complete agenda. Missing events will not change saved notes.</p> : null}
      <div className="space-y-2" aria-label="Calendar events">
        {events.map((event) => <article key={meetingCalendarEventKey(event)} className="space-y-2 rounded-xl border border-border p-4">
          <h3 className="break-words text-ui-base font-medium">{event.title || "Untitled event"}</h3>
          <p className="text-ui-base text-muted-foreground">{meetingCalendarTime(event)}</p>
          <p className="break-words text-ui-caption text-muted-foreground">{event.sourceName} · {event.calendarName}{event.location ? ` · ${event.location}` : ""}</p>
          <div className="flex flex-wrap items-center gap-2">
            {event.status === "cancelled" ? <span className="text-ui-caption text-warning">Cancelled · existing notes are kept</span> : <Button variant="outline" disabled={locked || Boolean(calendarError)} onClick={() => void meetings.openCalendarEvent(meetingCalendarEventKey(event), onOpenNotes)}>Open notes</Button>}
            {meetingJoinUrl(event.url) && event.status !== "cancelled" ? <Button variant="ghost" disabled={Boolean(calendarError)} onClick={() => void meetings.platform?.openExternal(meetingJoinUrl(event.url)!).then((result) => { if (!result.opened) toast("The event link could not be opened."); }).catch(() => toast("The event link could not be opened."))}><ExternalLink />Open event link</Button> : null}
          </div>
        </article>)}
        {!events.length && !calendarError ? <p className="py-6 text-center text-ui-base text-muted-foreground">{!settings.calendarIds.length ? "Select a calendar to show its events." : recent ? "No events in the past 7 days." : "No upcoming events in the next 30 days."}</p> : null}
      </div>
      <p className="text-ui-caption text-muted-foreground">Refreshes every minute while this view is open. macOS controls when Google, Outlook and other accounts sync. Changes made in Calendar appear here after that sync. Notes are never written back to calendar events.</p>
      <Button variant="ghost" disabled={locked} onClick={() => void meetings.disconnectCalendars().then((saved) => { if (saved) setSelectionDraft(null); })}>Disconnect calendars</Button>
    </>}
    {calendarError ? <p role="alert" className="text-ui-base text-destructive">{calendarError} Automatic refresh is paused. Previously shown events may be out of date.</p> : null}
  </section>;
}
