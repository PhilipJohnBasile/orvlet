import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

/**
 * Renders one Settings component in JSDOM with the real settings service on a temporary home folder
 * (and a temporary managed settings file path). Shared by settings UI behavior tests.
 */
export async function settingsHarness(render: () => Promise<unknown>) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-settings-ui-"));
  const priorHome = process.env.HOME;
  const priorPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;
  process.env.HOME = home;
  process.env.ORVLET_MANAGED_POLICY_FILE = join(home, "managed-settings.json");
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const names = [
    "window",
    "document",
    "navigator",
    "customElements",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLButtonElement",
    "DocumentFragment",
    "Node",
    "NodeFilter",
    "Element",
    "Event",
    "FocusEvent",
    "MouseEvent",
    "PointerEvent",
    "KeyboardEvent",
    "CustomEvent",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    let value =
      name === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : (dom.window as unknown as Record<string, unknown>)[name];
    if (["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name))
      value = (value as (...args: unknown[]) => unknown).bind(dom.window);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { createSettingService } = await import("@orvlet/services/node");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const component = (await render()) as Parameters<typeof createElement>[0];
  const settingService = createSettingService();
  const services = {
    settingService,
    broadcastService: { send: async () => undefined },
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
  };
  const root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root.render(
      createElement(
        ServiceProvider,
        { services: services as never },
        createElement(PlatformProvider, { platform: {} as never }, createElement(component)),
      ),
    ),
  );
  const settingsFile = join(home, ".orvlet", "v2", "setting.json");
  return {
    settingService,
    settingsFile,
    home,
    async click(testId: string) {
      const element = document.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
      assert.ok(element, `missing ${testId}`);
      await act(async () => {
        element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
      });
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    },
    async waitFor(check: () => boolean, label: string) {
      const deadline = Date.now() + 5000;
      while (!check() && Date.now() < deadline) {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
      }
      assert.ok(check(), label);
    },
    textarea() {
      return document.querySelector(
        '[data-testid="settings-raw-config-textarea"]',
      ) as HTMLTextAreaElement | null;
    },
    async type(value: string) {
      const element = this.textarea();
      assert.ok(element, "the editor is open");
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
      await act(async () => {
        setter.call(element, value);
        element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
    },
    errorText() {
      return document.querySelector('[data-testid="settings-raw-config-error"]')?.textContent ?? "";
    },
    async dispose() {
      await act(async () => root.unmount());
      // Radix focus scopes dispatch their unmount events from a timer.
      await new Promise((resolve) => setTimeout(resolve, 50));
      dom.window.close();
      for (const name of names) {
        const old = prior.get(name);
        if (old) Object.defineProperty(globalThis, name, old);
        else Reflect.deleteProperty(globalThis, name);
      }
      if (priorHome === undefined) delete process.env.HOME;
      else process.env.HOME = priorHome;
      if (priorPolicy === undefined) delete process.env.ORVLET_MANAGED_POLICY_FILE;
      else process.env.ORVLET_MANAGED_POLICY_FILE = priorPolicy;
      await rm(home, { recursive: true, force: true });
    },
  };
}

