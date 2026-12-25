// Main → window relay of messaging channels (specs/messaging-channels.md, "Ownership"): Main asks
// the ready windows front to back and waits for an answer; a window that does not have the task or
// the project answers not_found and the next one is asked. It also tells every window which tasks
// to watch. It keeps only the requests in flight, each with a timeout. Electron-free.
import { randomUUID } from "node:crypto";
import {
  MESSAGING_CHANNELS_WINDOW_TIMEOUT_MS,
  messagingChannelsError,
  messagingChannelsResultSchemas,
  type MessagingChannelsError,
  type MessagingChannelsWindowMethod,
  type MessagingChannelsWindowRequest,
  type MessagingChannelsWindowResponse,
  type MessagingChannelsWindowState,
} from "@orvlet/shared/messaging-channels";
import type { z } from "zod";

export type ChannelsWindowOutcome<M extends MessagingChannelsWindowMethod> =
  | { ok: true; result: z.infer<(typeof messagingChannelsResultSchemas)[M]> }
  | { ok: false; error: MessagingChannelsError };

export interface ChannelsRelayDeps {
  /** Main windows whose channels host is ready, front to back. */
  windowOrder(): number[];
  send(windowId: number, request: MessagingChannelsWindowRequest): boolean;
  sendState(windowId: number, state: MessagingChannelsWindowState): void;
  timeoutMs?: number;
}

interface Pending {
  windowId: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: { ok: true; result: unknown } | { ok: false; error: MessagingChannelsError }) => void;
}

export class ChannelsRelay {
  private readonly pending = new Map<string, Pending>();
  private state: MessagingChannelsWindowState = { active: false, watchedTaskIds: [] };

  constructor(private readonly deps: ChannelsRelayDeps) {}

  /** Asks the windows in order until one answers with something other than not_found. */
  async askFirst<M extends MessagingChannelsWindowMethod>(method: M, params: unknown): Promise<ChannelsWindowOutcome<M>> {
    const windows = this.deps.windowOrder();
    if (windows.length === 0) return { ok: false, error: messagingChannelsError("unavailable", "No Orvlet window is open.") };
    let last: ChannelsWindowOutcome<M> = { ok: false, error: messagingChannelsError("not_found", "Not found.") };
    for (const windowId of windows) {
      const outcome = await this.ask(windowId, method, params);
      if (outcome.ok) {
        const parsed = messagingChannelsResultSchemas[method].safeParse(outcome.result);
        return parsed.success
          ? { ok: true, result: parsed.data as z.infer<(typeof messagingChannelsResultSchemas)[M]> }
          : { ok: false, error: messagingChannelsError("unavailable", "Orvlet sent an invalid answer.") };
      }
      last = outcome;
      if (outcome.error.code !== "not_found") return outcome;
    }
    return last;
  }

  private ask(windowId: number, method: MessagingChannelsWindowMethod, params: unknown) {
    return new Promise<{ ok: true; result: unknown } | { ok: false; error: MessagingChannelsError }>((resolve) => {
      const requestId = randomUUID();
      const settle: Pending["resolve"] = (outcome) => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        resolve(outcome);
      };
      const timer = setTimeout(
        () => settle({ ok: false, error: messagingChannelsError("unavailable", "Orvlet did not answer. Try again.") }),
        this.deps.timeoutMs ?? MESSAGING_CHANNELS_WINDOW_TIMEOUT_MS,
      );
      this.pending.set(requestId, { windowId, timer, resolve: settle });
      if (!this.deps.send(windowId, { requestId, method, params })) {
        settle({ ok: false, error: messagingChannelsError("unavailable", "The Orvlet window is not available.") });
      }
    });
  }

  /** A window's answer; answers from another window than the one asked are ignored. */
  resolve(windowId: number, response: MessagingChannelsWindowResponse): void {
    const entry = this.pending.get(response.requestId);
    if (!entry || entry.windowId !== windowId) return;
    entry.resolve(response.ok ? { ok: true, result: response.result } : { ok: false, error: response.error });
  }

  forgetWindow(windowId: number): void {
    for (const entry of this.pending.values()) {
      if (entry.windowId === windowId) {
        entry.resolve({ ok: false, error: messagingChannelsError("unavailable", "The Orvlet window closed.") });
      }
    }
  }

  failAll(message: string): void {
    for (const entry of this.pending.values()) entry.resolve({ ok: false, error: messagingChannelsError("unavailable", message) });
  }

  setState(state: MessagingChannelsWindowState): void {
    const changed = JSON.stringify(state) !== JSON.stringify(this.state);
    this.state = state;
    if (changed) for (const windowId of this.deps.windowOrder()) this.deps.sendState(windowId, state);
  }

  /** The current watch state for a window that just became ready. */
  sendStateTo(windowId: number): void {
    this.deps.sendState(windowId, this.state);
  }
}
