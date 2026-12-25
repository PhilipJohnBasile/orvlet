import { useEffect, useRef, useState } from "react";
import type { MeetingPage, MeetingEdit, MeetingTarget, MeetingCaptureRead, MeetingCalendarSettings, MeetingCalendarSnapshot } from "@orvlet/shared/meetings";
import type { ModelSelection } from "@orvlet/shared";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";

export function useMeetings(target: MeetingTarget) {
  const service = useOptionalBaseWorkspaceServices()?.meetingsService;
  const platform = usePlatform();
  const [pages, setPages] = useState<Array<Pick<MeetingPage, "id" | "title" | "updatedAt" | "status">>>([]);
  const [page, setPage] = useState<MeetingPage | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [calendarSettings, setCalendarSettings] = useState<MeetingCalendarSettings | null>(null);
  const [calendar, setCalendar] = useState<MeetingCalendarSnapshot | null>(null);
  const [calendarError, setCalendarError] = useState("");
  const connection = useRef<MeetingCalendarSettings | null>(null);
  const calendarFailed = useRef(false);
  const current = useRef<MeetingPage | null>(null);
  const pending = useRef<MeetingEdit>({});
  const capture = useRef<string | null>(null);
  const operation = useRef<string | null>(null);
  const undelivered = useRef<MeetingPage["segments"]>([]);
  const tail = useRef<Promise<unknown>>(Promise.resolve());
  const mounted = useRef(true);
  const serial = <T,>(action: () => Promise<T>): Promise<T> => {
    const next = tail.current.then(action, action);
    tail.current = next.catch(() => undefined);
    return next;
  };
  const apply = (value: MeetingPage) => {
    current.current = value;
    if (mounted.current) setPage({ ...value, ...pending.current });
  };
  const report = (caught: unknown) => { if (mounted.current) setError(caught instanceof Error ? caught.message : String(caught)); };
  const refresh = async () => { if (service) { const list = await service.list(target); if (mounted.current) setPages(list); } };
  const applyConnection = (value: MeetingCalendarSettings) => {
    connection.current = value;
    if (mounted.current) setCalendarSettings(value);
  };
  const refreshCalendar = async () => {
    if (!service || capture.current || operation.current || Object.keys(pending.current).length) return;
    try {
      const settings = await service.getCalendarSettings(target);
      applyConnection(settings);
      if (!settings.enabled) { if (mounted.current) setCalendar(null); return; }
      const snapshot = await service.refreshCalendar(target);
      if (!mounted.current) return;
      setCalendar(snapshot); setCalendarError(""); calendarFailed.current = false;
      await refresh();
      if (current.current && !Object.keys(pending.current).length && !undelivered.current.length) {
        const id = current.current.id;
        const updated = await service.get({ ...target, id });
        if (current.current?.id === id && !Object.keys(pending.current).length) apply(updated);
      }
    } catch (caught) {
      calendarFailed.current = true;
      if (mounted.current) setCalendarError(caught instanceof Error ? caught.message : "Calendar refresh failed. Choose Refresh to try again.");
    }
  };
  const persist = async () => {
    if (service && current.current && undelivered.current.length) {
      while (undelivered.current.length) {
        const batch = undelivered.current.slice(0, 4);
        apply(await service.append({ ...target, id: current.current.id, segments: batch }));
        undelivered.current.splice(0, batch.length);
      }
    }
    const selected = current.current;
    if (!service || !selected || !Object.keys(pending.current).length) return;
    const edit = pending.current;
    pending.current = {};
    try { apply(await service.update({ ...target, id: selected.id, revision: selected.revision, edit })); }
    catch (caught) { pending.current = { ...edit, ...pending.current }; throw caught; }
  };
  const acceptCapture = async (result: MeetingCaptureRead) => {
    undelivered.current.push(...result.segments);
    if (!result.active) {
      capture.current = null;
      if (mounted.current) setRecording(false);
      pending.current = { ...pending.current, status: result.warning ? "interrupted" : "stopped", warning: result.warning };
    }
    await persist();
    if (!result.active) await refresh();
  };
  const collect = async (stop: boolean) => {
    if (!service || !current.current || !capture.current || !platform?.readMeetingCapture) return;
    const result = await platform.readMeetingCapture({ captureId: capture.current, ...(stop ? { stop: true } : {}) });
    // Persist before consuming another batch; Save can retry a failed disk write without re-recording.
    try { await acceptCapture(result); }
    catch (caught) {
      if (result.active && capture.current) {
        const final = await platform.readMeetingCapture({ captureId: capture.current, stop: true }).catch(() => null);
        if (final) undelivered.current.push(...final.segments);
      }
      pending.current = { ...pending.current, status: "interrupted", warning: "Recording stopped because notes could not be saved. Keep this window open and choose Save to retry." };
      capture.current = null;
      if (mounted.current) setRecording(false);
      throw caught;
    }
  };
  const latest = useRef({ collect, persist, refresh, refreshCalendar });
  latest.current = { collect, persist, refresh, refreshCalendar };
  useEffect(() => {
    mounted.current = true;
    void latest.current.refresh().catch(report);
    void serial(() => latest.current.refreshCalendar()).catch(report);
    let polling = false;
    const timer = setInterval(() => {
      if (capture.current && !polling) {
        polling = true;
        void serial(() => latest.current.collect(false)).catch(report).finally(() => { polling = false; });
      }
    }, 12_000);
    let calendarPolling = false;
    const calendarTimer = setInterval(() => {
      if (document.visibilityState !== "visible" || !connection.current?.enabled || calendarFailed.current || calendarPolling) return;
      calendarPolling = true;
      void serial(() => latest.current.refreshCalendar()).finally(() => { calendarPolling = false; });
    }, 60_000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      clearInterval(calendarTimer);
      void serial(async () => { await latest.current.collect(true); await latest.current.persist(); }).catch(() => undefined);
      if (operation.current) void service?.cancel({ ...target, operationId: operation.current }).catch(() => undefined);
    };
  // The host keys this hook by workspace identity; no state crosses project boundaries.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service]);
  const act = async (action: () => Promise<void>) => {
    setBusy(true); setError("");
    try { await serial(action); return true; } catch (caught) { report(caught); return false; }
    finally { if (mounted.current) setBusy(false); }
  };
  const startCapture = async (includeSystemAudio: boolean) => {
    if (!current.current || !platform?.startMeetingCapture) throw new Error("Meeting capture is available in the Mac app.");
    if (current.current.segments.length) throw new Error("Create a new meeting for a new recording.");
    await persist();
    const result = await platform.startMeetingCapture({ includeSystemAudio, consent: true });
    capture.current = result.captureId;
    try {
      pending.current = { status: "recording", warning: "" };
      await persist(); setRecording(true);
    } catch (caught) {
      await platform.readMeetingCapture?.({ captureId: result.captureId, stop: true }).catch(() => undefined);
      capture.current = null; throw caught;
    }
  };
  const startNewCapture = async (includeSystemAudio: boolean) => {
    if (!service || !platform?.startMeetingCapture) throw new Error("Meeting capture is available in the Mac app.");
    await persist(); pending.current = {};
    apply(await service.create(target));
    await refresh();
    await startCapture(includeSystemAudio);
  };
  return {
    page, pages, busy, error, recording, summarizing, platform, available: Boolean(service), unsaved: Object.keys(pending.current).length > 0 || undelivered.current.length > 0,
    calendar, calendarSettings, calendarError,
    refreshCalendar: () => act(async () => { await persist(); await refreshCalendar(); }),
    connectCalendars: () => act(async () => {
      if (!service || !platform?.getAppleConnectorsStatus || !platform.requestAppleConnectorAccess) throw new Error("Calendar sync is available in the Mac app.");
      let status = await platform.getAppleConnectorsStatus();
      if (!status.supported || !status.helperAvailable) throw new Error(status.unsupportedReason ?? "The calendar helper is unavailable.");
      if (status.authorization?.calendar !== "granted") status = await platform.requestAppleConnectorAccess("calendar");
      if (status.authorization?.calendar !== "granted") throw new Error("Calendar access is not granted. Allow Orvlet in System Settings → Privacy & Security → Calendars, then connect again.");
      const settings = await service.getCalendarSettings(target);
      applyConnection(await service.setCalendarSettings({ ...target, settings: { ...settings, enabled: true } }));
      await refreshCalendar();
    }),
    setCalendarSelection: (calendarIds: string[]) => act(async () => {
      if (!service || !connection.current) return;
      applyConnection(await service.setCalendarSettings({ ...target, settings: { ...connection.current, calendarIds } }));
      setCalendar(null); await persist(); await refreshCalendar();
    }),
    disconnectCalendars: () => act(async () => {
      if (!service || !connection.current) return;
      applyConnection(await service.setCalendarSettings({ ...target, settings: { ...connection.current, enabled: false, calendarIds: [] } }));
      setCalendar(null); setCalendarError(""); calendarFailed.current = false;
    }),
    openCalendarEvent: (eventKey: string, onOpened: () => void) => act(async () => {
      if (!service || capture.current || operation.current) return;
      await persist(); pending.current = {};
      apply(await service.openCalendarEvent({ ...target, eventKey })); await refresh(); onOpened();
    }),
    edit(edit: MeetingEdit) { pending.current = { ...pending.current, ...edit }; setPage((value) => value ? { ...value, ...edit } : value); },
    save: () => act(async () => { await persist(); await refresh(); }),
    open: (id: string) => act(async () => {
      if (!service || capture.current) return;
      await persist(); pending.current = {};
      const selected = await service.get({ ...target, id });
      apply(selected);
      // A persisted recording without a live lease cannot be declared complete.
      if (selected.status === "recording" && !(await platform?.isMeetingCaptureActive?.())) {
        pending.current = { status: "interrupted", warning: "Recording was interrupted. The final segment may be missing." };
        await persist();
      }
    }),
    create: () => act(async () => { if (!service || capture.current) return; await persist(); pending.current = {}; apply(await service.create(target)); await refresh(); }),
    start: (includeSystemAudio: boolean) => act(async () => { await startCapture(includeSystemAudio); }),
    // Row 2524: the menu-bar switch creates the meeting page and starts capture in one action.
    startNew: (includeSystemAudio: boolean) => act(async () => { await startNewCapture(includeSystemAudio); }),
    stop: async () => {
      if (!capture.current || !platform?.readMeetingCapture) return;
      // Ask Main to stop the hardware immediately, even while a previous batch is transcribing.
      const result = platform.readMeetingCapture({ captureId: capture.current, stop: true });
      void result.catch(() => undefined);
      await act(async () => { await acceptCapture(await result); await persist(); });
    },
    async close(onClose: () => void) { await act(async () => { await collect(true); await persist(); onClose(); }); },
    async summarize(selection: ModelSelection) {
      if (!service) return;
      setSummarizing(true); setError("");
      const id = crypto.randomUUID(); operation.current = id;
      try {
        await serial(persist);
        if (!current.current) return;
        const result = await service.summarize({ ...target, id: current.current.id, selection, operationId: id });
        if (operation.current === id && mounted.current) { apply(result); await refresh(); }
      } catch (caught) { report(caught); }
      finally { if (operation.current === id) operation.current = null; if (mounted.current) setSummarizing(false); }
    },
    async cancel() { if (operation.current) await service?.cancel({ ...target, operationId: operation.current }).catch(report); },
  };
}
