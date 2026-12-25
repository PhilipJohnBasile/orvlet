// Environment-owned browser tabs (specs/environment-browser-tabs.md, row 3028). A tab belongs to the host, not to a
// client: any connected device lists the same tabs, agents keep using a tab while no device is attached, `localhost`
// resolves on the host, and typing needs a control lease that a device takes first and releases afterwards.
// Read-only connections can watch frames but never hold control. The browser itself is injected (`TabDriver`).
import { randomUUID } from "node:crypto";

export interface TabDriver {
  open(url: string): Promise<{ handle: string; title: string; url: string }>;
  navigate(handle: string, url: string): Promise<{ title: string; url: string }>;
  evaluate(handle: string, expression: string): Promise<unknown>;
  screenshot(handle: string): Promise<Uint8Array>;
  type(handle: string, text: string): Promise<void>;
  click(handle: string, x: number, y: number): Promise<void>;
  close(handle: string): Promise<void>;
}

export interface EnvironmentTab {
  id: string;
  url: string;
  title: string;
  openedBy: "user" | "agent";
  /** Device holding control, if any. */
  controller: string | null;
}

export type TabRefusal = "no-such-tab" | "no-such-device" | "read-only" | "held-by-other" | "not-controller" | "unsafe-url";

const SAFE_SCHEMES = new Set(["http:", "https:"]);

export class EnvironmentBrowserTabs {
  private readonly tabs = new Map<string, EnvironmentTab & { handle: string }>();
  private readonly devices = new Map<string, { readOnly: boolean }>();

  constructor(
    private readonly driver: TabDriver,
    private readonly hooks: { onTabClosed?(tabId: string): void | Promise<void> } = {},
  ) {}

  /** The device holding control of a tab, or null (the remote tab bridge routes its events by this). */
  controllerOf(tabId: string): string | null {
    return this.tabs.get(tabId)?.controller ?? null;
  }

  /** The tab a driver handle belongs to, if it is registered yet. */
  tabIdForHandle(handle: string): string | null {
    for (const tab of this.tabs.values()) if (tab.handle === handle) return tab.id;
    return null;
  }

  controllerForHandle(handle: string): string | null {
    const tabId = this.tabIdForHandle(handle);
    return tabId ? this.controllerOf(tabId) : null;
  }

  /** The driver handle behind a tab (the host keys its page bridge by handle). */
  handleOf(tabId: string): string | null {
    return this.tabs.get(tabId)?.handle ?? null;
  }

  /** Records a page's current title and address (a popup is adopted before it has either). */
  notePageInfo(handle: string, info: { title: string; url: string }): void {
    const tabId = this.tabIdForHandle(handle);
    const tab = tabId ? this.tabs.get(tabId) : undefined;
    if (!tab) return;
    if (info.title) tab.title = info.title;
    if (info.url && info.url !== "about:blank") tab.url = info.url;
  }

  /** Registers a page the driver already holds (a popup) as a tab of its own. */
  adopt(handle: string, info: { title: string; url: string }, openedBy: "user" | "agent"): EnvironmentTab {
    const existing = this.tabIdForHandle(handle);
    if (existing) return this.view(this.tabs.get(existing)!);
    const tab = { id: randomUUID(), handle, url: info.url, title: info.title, openedBy, controller: null as string | null };
    this.tabs.set(tab.id, tab);
    return this.view(tab);
  }

  private static checkUrl(url: string): boolean {
    try {
      return SAFE_SCHEMES.has(new URL(url).protocol);
    } catch {
      return false;
    }
  }

  private view(tab: EnvironmentTab & { handle: string }): EnvironmentTab {
    return { id: tab.id, url: tab.url, title: tab.title, openedBy: tab.openedBy, controller: tab.controller };
  }

  /** The same list for every device, and for an agent with no device at all. */
  list(): EnvironmentTab[] {
    return [...this.tabs.values()].map((tab) => this.view(tab));
  }

  async open(url: string, openedBy: "user" | "agent"): Promise<EnvironmentTab | { refused: TabRefusal }> {
    if (!EnvironmentBrowserTabs.checkUrl(url)) return { refused: "unsafe-url" };
    const opened = await this.driver.open(url);
    const tab = { id: randomUUID(), handle: opened.handle, url: opened.url, title: opened.title, openedBy, controller: null as string | null };
    this.tabs.set(tab.id, tab);
    return this.view(tab);
  }

  /**
   * Open a tab on a page the driver already names (`about:blank` from the Browser tool's newTab,
   * never an address supplied by a device or a page), so the address policy above is not bypassed.
   */
  async openBlank(openedBy: "user" | "agent"): Promise<EnvironmentTab> {
    const opened = await this.driver.open("about:blank");
    const tab = { id: randomUUID(), handle: opened.handle, url: opened.url, title: opened.title, openedBy, controller: null as string | null };
    this.tabs.set(tab.id, tab);
    return this.view(tab);
  }

  async agentNavigate(tabId: string, url: string): Promise<EnvironmentTab | { refused: TabRefusal }> {
    const tab = this.tabs.get(tabId);
    if (!tab) return { refused: "no-such-tab" };
    if (!EnvironmentBrowserTabs.checkUrl(url)) return { refused: "unsafe-url" };
    const next = await this.driver.navigate(tab.handle, url);
    tab.url = next.url;
    tab.title = next.title;
    return this.view(tab);
  }

  async agentEvaluate(tabId: string, expression: string): Promise<unknown> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error("No such tab.");
    return await this.driver.evaluate(tab.handle, expression);
  }

  /** The agent's own view of a tab (the Browser tool): the same frame a watching device sees. */
  async agentFrame(tabId: string): Promise<Uint8Array> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error("No such tab.");
    return await this.driver.screenshot(tab.handle);
  }

  connect(deviceId: string, options: { readOnly: boolean }): void {
    this.devices.set(deviceId, { readOnly: options.readOnly });
  }

  /** A device leaving releases the control it held; the tabs and the agent's use of them are untouched. */
  disconnect(deviceId: string): void {
    this.devices.delete(deviceId);
    for (const tab of this.tabs.values()) if (tab.controller === deviceId) tab.controller = null;
  }

  takeControl(deviceId: string, tabId: string): { ok: true } | { refused: TabRefusal } {
    const device = this.devices.get(deviceId);
    const tab = this.tabs.get(tabId);
    if (!device) return { refused: "no-such-device" };
    if (!tab) return { refused: "no-such-tab" };
    if (device.readOnly) return { refused: "read-only" };
    if (tab.controller && tab.controller !== deviceId) return { refused: "held-by-other" };
    tab.controller = deviceId;
    return { ok: true };
  }

  releaseControl(deviceId: string, tabId: string): { ok: true } | { refused: TabRefusal } {
    const tab = this.tabs.get(tabId);
    if (!tab) return { refused: "no-such-tab" };
    if (tab.controller !== deviceId) return { refused: "not-controller" };
    tab.controller = null;
    return { ok: true };
  }

  /** Watching is allowed to every connected device, read-only ones included. */
  async frame(deviceId: string, tabId: string): Promise<Uint8Array | { refused: TabRefusal }> {
    if (!this.devices.has(deviceId)) return { refused: "no-such-device" };
    const tab = this.tabs.get(tabId);
    if (!tab) return { refused: "no-such-tab" };
    return await this.driver.screenshot(tab.handle);
  }

  async input(deviceId: string, tabId: string, event: { kind: "text"; text: string } | { kind: "click"; x: number; y: number }): Promise<{ ok: true } | { refused: TabRefusal }> {
    const device = this.devices.get(deviceId);
    const tab = this.tabs.get(tabId);
    if (!device) return { refused: "no-such-device" };
    if (!tab) return { refused: "no-such-tab" };
    if (device.readOnly) return { refused: "read-only" };
    if (tab.controller !== deviceId) return { refused: "not-controller" };
    if (event.kind === "text") await this.driver.type(tab.handle, event.text);
    else await this.driver.click(tab.handle, event.x, event.y);
    return { ok: true };
  }

  async close(tabId: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    // The hook runs first, while the tab (and its controller) is still known: it revokes download offers.
    await this.hooks.onTabClosed?.(tabId);
    this.tabs.delete(tabId);
    await this.driver.close(tab.handle);
  }
}
