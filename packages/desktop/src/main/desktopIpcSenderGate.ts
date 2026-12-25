/**
 * Sender check for every IPC channel Main registers (specs/standalone-desktop.md, "Renderer
 * security"). Privileged channels answer only the main frame of an Orvlet window (a `window`
 * webContents) whose frame URL is the Orvlet interface. Subframes, `<webview>` guests (embedded
 * browser, artifacts, MCP Apps), offscreen pages and any stray navigation are refused.
 *
 * The gate wraps `ipcMain` once, before any channel is registered, so a new channel cannot forget
 * the check. Channels that are designed for other senders are listed in `exemptChannels` and do
 * their own validation.
 */

export interface IpcSenderFacts {
  /** `webContents.getType()` of the sender. */
  senderType: string | undefined;
  /** Whether the sending frame is its webContents' main frame. */
  isMainFrame: boolean;
  /** URL of the sending frame; empty when the frame is gone. */
  frameUrl: string;
}

export function isTrustedAppIpcSender(
  facts: IpcSenderFacts,
  isAppUrl: (url: string) => boolean,
): boolean {
  if (facts.senderType !== "window") return false;
  if (!facts.isMainFrame) return false;
  return facts.frameUrl.length > 0 && isAppUrl(facts.frameUrl);
}

interface GateEvent {
  sender?: { getType?: () => string; mainFrame?: unknown } | null;
  senderFrame?: { url?: string } | null;
  returnValue?: unknown;
}

export function readIpcSenderFacts(event: GateEvent): IpcSenderFacts {
  const frame = event.senderFrame ?? null;
  let senderType: string | undefined;
  try {
    senderType = event.sender?.getType?.();
  } catch {
    senderType = undefined;
  }
  let mainFrame: unknown = null;
  try {
    mainFrame = event.sender?.mainFrame ?? null;
  } catch {
    mainFrame = null;
  }
  return {
    senderType,
    isMainFrame: frame !== null && mainFrame !== null && frame === mainFrame,
    frameUrl: typeof frame?.url === "string" ? frame.url : "",
  };
}

type Listener = (event: GateEvent, ...args: unknown[]) => unknown;

/** The subset of `ipcMain` the gate wraps. */
export interface GateableIpcMain {
  handle(channel: string, listener: Listener): void;
  handleOnce(channel: string, listener: Listener): void;
  on(channel: string, listener: Listener): unknown;
  once(channel: string, listener: Listener): unknown;
  addListener(channel: string, listener: Listener): unknown;
  prependListener(channel: string, listener: Listener): unknown;
  removeListener(channel: string, listener: Listener): unknown;
  off(channel: string, listener: Listener): unknown;
}

const INSTALLED = Symbol.for("orvlet.ipcSenderGate");

export function installAppIpcSenderGate(
  target: GateableIpcMain,
  options: {
    isAppUrl: (url: string) => boolean;
    exemptChannels: ReadonlySet<string>;
    onRejected: (channel: string, facts: IpcSenderFacts) => void;
  },
): void {
  const marked = target as GateableIpcMain & { [INSTALLED]?: boolean };
  if (marked[INSTALLED]) return;
  marked[INSTALLED] = true;
  const wrappers = new Map<string, WeakMap<Listener, Listener>>();
  const wrap = (channel: string, listener: Listener, invoke: boolean): Listener => {
    if (options.exemptChannels.has(channel) || typeof listener !== "function") return listener;
    let perChannel = wrappers.get(channel);
    if (!perChannel) {
      perChannel = new WeakMap();
      wrappers.set(channel, perChannel);
    }
    const existing = perChannel.get(listener);
    if (existing) return existing;
    const guarded: Listener = function (this: unknown, event, ...args) {
      const facts = readIpcSenderFacts(event);
      if (!isTrustedAppIpcSender(facts, options.isAppUrl)) {
        options.onRejected(channel, facts);
        if (invoke) throw new Error("IPC request from an unexpected frame");
        // A synchronous sender must not hang waiting for an answer.
        try {
          event.returnValue = null;
        } catch {
          // Not a synchronous message.
        }
        return undefined;
      }
      return listener.call(this, event, ...args);
    };
    perChannel.set(listener, guarded);
    return guarded;
  };
  const unwrap = (channel: string, listener: Listener): Listener =>
    wrappers.get(channel)?.get(listener) ?? listener;

  const original = {
    handle: target.handle.bind(target),
    handleOnce: target.handleOnce.bind(target),
    on: target.on.bind(target),
    once: target.once.bind(target),
    addListener: target.addListener.bind(target),
    prependListener: target.prependListener.bind(target),
    removeListener: target.removeListener.bind(target),
    off: target.off.bind(target),
  };
  target.handle = (channel, listener) => original.handle(channel, wrap(channel, listener, true));
  target.handleOnce = (channel, listener) =>
    original.handleOnce(channel, wrap(channel, listener, true));
  target.on = (channel, listener) => original.on(channel, wrap(channel, listener, false));
  target.once = (channel, listener) => original.once(channel, wrap(channel, listener, false));
  target.addListener = (channel, listener) =>
    original.addListener(channel, wrap(channel, listener, false));
  target.prependListener = (channel, listener) =>
    original.prependListener(channel, wrap(channel, listener, false));
  target.removeListener = (channel, listener) =>
    original.removeListener(channel, unwrap(channel, listener));
  target.off = (channel, listener) => original.off(channel, unwrap(channel, listener));
}
