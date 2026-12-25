import { subscribeHerdJournal } from "./herdJournalSubscription.js";
// Connection-scoped waits and pushed events for the local Herd socket API.
import type { Socket } from "node:net";
import type { OrvletPaneView } from "../app/paneStatusTracker.js";
import type { HerdSocketBackend } from "../app/ports.js";
import type { HerdIdMap } from "../domain/herdIds.js";
import { herdrCompatibleStatus } from "../domain/herdView.js";

export const HERD_MAX_WAIT_MS = 10 * 60_000;
export const HERD_MAX_PENDING_WRITE_BYTES = 1024 * 1024;

export interface HerdSocketSubscriptions {
  wait(target: unknown, requestedStates: unknown, timeoutMs: number): Promise<{ pane: OrvletPaneView; status: string } | null>;
  subscribe(
    params: Record<string, unknown>,
    requestId: string,
    setAfterAcknowledgement: (callback: () => void) => void,
  ): Promise<void>;
  close(): void;
}

export function createHerdSocketSubscriptions(input: {
  socket: Socket;
  backend: HerdSocketBackend;
  ids: HerdIdMap;
  write(value: unknown): void;
  reserveSubscriber(): () => void;
}): HerdSocketSubscriptions {
  const { socket, backend, ids, write, reserveSubscriber } = input;
  let stopEvents: (() => void) | null = null;
  let pendingAdmissionRelease: (() => void) | null = null;
  let subscribing = false;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    pendingAdmissionRelease?.();
    pendingAdmissionRelease = null;
    subscribing = false;
    stopEvents?.();
    stopEvents = null;
  };

  const wait = (
    target: unknown,
    requestedStates: unknown,
    timeoutMs: number,
  ): Promise<{ pane: OrvletPaneView; status: string } | null> => {
    const until = Array.isArray(requestedStates) && requestedStates.length > 0
      ? requestedStates.map(String)
      : ["done", "idle"];
    return new Promise((resolve, reject) => {
      let settled = false;
      let stop: (() => void) | null = null;
      let stopWhenAssigned = false;
      const timer = setTimeout(() => finish(null), timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        socket.off("close", onClose);
        if (stop) {
          const dispose = stop;
          stop = null;
          dispose();
        } else {
          stopWhenAssigned = true;
        }
      };
      const finish = (value: { pane: OrvletPaneView; status: string } | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onClose = () => finish(null);
      socket.once("close", onClose);
      void (async () => {
        try {
          const panes = await backend.panes();
          if (settled) return;
          const pane = panes.find((entry) => ids.paneId(entry.workspaceKey, entry.terminalId) === target);
          if (!pane) {
            fail(Object.assign(new Error("pane not found"), { code: "not_found" }));
            return;
          }
          if (until.includes(herdrCompatibleStatus(pane.status))) {
            finish({ pane, status: herdrCompatibleStatus(pane.status) });
            return;
          }
          const dispose = backend.watch((currentPanes) => {
            const current = currentPanes.find(
              (entry) => ids.paneId(entry.workspaceKey, entry.terminalId) === target,
            );
            if (!current) finish(null);
            else if (until.includes(herdrCompatibleStatus(current.status)))
              finish({ pane: current, status: herdrCompatibleStatus(current.status) });
          });
          stop = dispose;
          if (stopWhenAssigned || settled) {
            stop = null;
            dispose();
          }
        } catch (error) {
          fail(error);
        }
      })();
    });
  };

  const subscribe = async (
    params: Record<string, unknown>,
    requestId: string,
    setAfterAcknowledgement: (callback: () => void) => void,
  ) => {
    if (stopEvents || subscribing) throw Object.assign(new Error("already subscribed"), { code: "invalid_params" });
    const releaseSubscriber = reserveSubscriber();
    subscribing = true;
    let slotHeld = true;
    const releaseSlot = () => {
      if (!slotHeld) return;
      slotHeld = false;
      releaseSubscriber();
    };
    pendingAdmissionRelease = releaseSlot;
    const wanted = Array.isArray(params.subscriptions) ? (params.subscriptions as Array<Record<string, unknown>>) : [];
    const wants = (type: string, paneId: string) =>
      wanted.some((entry) => entry.type === type && (entry.pane_id === undefined || entry.pane_id === paneId));
    try {
      if (backend.eventJournal) {
        const admission = backend.eventJournal.cursor();
        await backend.panes();
        if (closed || socket.destroyed) return;
        const requested = params.stream_id === undefined && params.after_sequence === undefined
          ? { ...params, stream_id: admission.stream_id, after_sequence: admission.sequence } : params;
        const stop = subscribeHerdJournal({ journal: backend.eventJournal, socket, params: requested, requestId,
          write, release: releaseSlot, maxBytes: HERD_MAX_PENDING_WRITE_BYTES, setAfterAcknowledgement });
        stopEvents = stop; subscribing = false; pendingAdmissionRelease = null;
        if (closed || socket.destroyed) stop();
        return;
      }
      // Sample before admission. Diff the watcher's first snapshot against this baseline so
      // changes between the sample and listener registration are delivered after the ack.
      const baseline = await backend.panes();
      if (closed || socket.destroyed) return;

      const paneIdOf = (pane: OrvletPaneView) => ids.paneId(pane.workspaceKey, pane.terminalId);
      let previous = new Map(baseline.map((pane) => [paneIdOf(pane), { ...pane }]));
      let acknowledged = false;
      let lost = false;
      let lossSent = false;
      let disposed = false;
      let watchAttached = false;
      let disposeAfterAttach = false;
      let watchStop: (() => void) | null = null;
      let queuedEvents: string[] = [];
      let queuedBytes = 0;

      const dispose = () => {
        if (!disposed) {
          disposed = true;
          releaseSlot();
        }
        if (stopEvents === dispose) stopEvents = null;
        if (watchStop) {
          const stop = watchStop;
          watchStop = null;
          stop();
        } else if (!watchAttached) {
          disposeAfterAttach = true;
        }
      };
      const sendLoss = () => {
        if (!acknowledged || lossSent || closed) return;
        lossSent = true;
        write({ id: requestId, error: { code: "events_lost", message: "subscriber fell behind" } });
        dispose();
        socket.end();
      };
      const loseEvents = () => {
        if (lost) return;
        lost = true;
        queuedEvents = [];
        queuedBytes = 0;
        if (watchStop) dispose();
        else disposeAfterAttach = true;
        sendLoss();
      };
      const sendEvent = (event: unknown) => {
        if (lost || closed) return;
        const line = `${JSON.stringify(event)}\n`;
        const bytes = Buffer.byteLength(line);
        if (!acknowledged) {
          if (queuedBytes + bytes > HERD_MAX_PENDING_WRITE_BYTES) {
            loseEvents();
            return;
          }
          queuedEvents.push(line);
          queuedBytes += bytes;
          return;
        }
        if (socket.writableLength + bytes > HERD_MAX_PENDING_WRITE_BYTES) {
          loseEvents();
          return;
        }
        socket.write(line);
      };
      const onPanes = (panes: OrvletPaneView[]) => {
        if (lost || closed) return;
        const next = new Map(panes.map((pane) => [paneIdOf(pane), { ...pane }]));
        for (const pane of panes) {
          const paneId = paneIdOf(pane);
          const before = previous.get(paneId);
          if (!before && wants("pane.created", paneId)) sendEvent({ event: "pane.created", data: { pane_id: paneId } });
          if (before && before.status !== pane.status && wants("pane.agent_status_changed", paneId)) {
            sendEvent({ event: "pane.agent_status_changed", data: { pane_id: paneId, agent: pane.agent, agent_status: herdrCompatibleStatus(pane.status) } });
          }
        }
        for (const paneId of previous.keys()) {
          if (!next.has(paneId) && wants("pane.closed", paneId)) sendEvent({ event: "pane.closed", data: { pane_id: paneId } });
        }
        previous = next;
      };

      watchStop = backend.watch(onPanes);
      watchAttached = true;
      stopEvents = dispose;
      subscribing = false;
      pendingAdmissionRelease = null;
      // Registration may synchronously close the connection before its disposer is assigned.
      if (disposeAfterAttach || lost || closed || socket.destroyed) dispose();
      setAfterAcknowledgement(() => {
        acknowledged = true;
        if (closed) {
          dispose();
          return;
        }
        if (lost) {
          sendLoss();
          return;
        }
        for (const line of queuedEvents) {
          const bytes = Buffer.byteLength(line);
          if (socket.writableLength + bytes > HERD_MAX_PENDING_WRITE_BYTES) {
            loseEvents();
            break;
          }
          socket.write(line);
        }
        queuedEvents = [];
        queuedBytes = 0;
      });
    } catch (error) {
      releaseSlot();
      subscribing = false;
      pendingAdmissionRelease = null;
      throw error;
    } finally {
      if (closed || socket.destroyed) {
        releaseSlot();
        subscribing = false;
        pendingAdmissionRelease = null;
      }
    }
  };

  socket.on("close", close);
  socket.on("error", close);
  return { wait, subscribe, close };
}
