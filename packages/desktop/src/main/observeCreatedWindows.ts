// SPDX-License-Identifier: Apache-2.0
import type { BrowserWindow } from "electron";

type OnWindow = (window: BrowserWindow) => void;
type OnCreated = (event: unknown, window: BrowserWindow) => void;
interface WindowEvents {
  on(event: "browser-window-created", listener: OnCreated): void;
  off(event: "browser-window-created", listener: OnCreated): void;
}

const subscriptions = new WeakMap<WindowEvents, { listeners: Set<OnWindow>; dispatch: OnCreated }>();

/** Share a single Electron listener across independently installed Main services. */
export function observeCreatedWindows(source: WindowEvents, handle: OnWindow): () => void {
  let observers = subscriptions.get(source);
  if (!observers) {
    const listeners = new Set<OnWindow>();
    const dispatch: OnCreated = (_event, window) => {
      for (const listener of [...listeners]) listener(window);
    };
    observers = { listeners, dispatch };
    subscriptions.set(source, observers);
    source.on("browser-window-created", dispatch);
  }
  const { listeners, dispatch } = observers;
  const subscription: OnWindow = (window) => handle(window);
  listeners.add(subscription);
  return () => {
    if (listeners.delete(subscription) && !listeners.size) {
      subscriptions.delete(source);
      source.off("browser-window-created", dispatch);
    }
  };
}
