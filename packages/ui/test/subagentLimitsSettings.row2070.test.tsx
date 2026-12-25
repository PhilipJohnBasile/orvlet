// Settings → Agent behavior → Subagents (row 2070) in jsdom: the global default and the open project's
// override with its Global/Custom tag, saving through the Host service and clearing back to the default.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/subagentLimitsSettings.row2070.test.tsx
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Node", "KeyboardEvent", "MouseEvent", "Event", "MutationObserver", "Element", "Text", "InputEvent", "localStorage", "IS_REACT_ACT_ENVIRONMENT", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "DOMRect", "customElements", "CSSStyleSheet", "ShadowRoot", "DocumentFragment", "CustomEvent", "DOMParser", "HTMLTemplateElement"]) {
  const value = name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: value ?? class {} });
}
const { createRoot } = await import("react-dom/client");
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { OrvletIntlProvider: IntlProvider } = await import("../src/i18n/IntlProvider.js");
const { SubagentLimitsSettings } = await import("../src/settings/agent-behavior/SubagentLimitsSettings.js");
const limits = await import("@orvlet/shared/subagent-limits");

function fakeService() {
  let file = limits.emptySubagentLimitsFile();
  const saves: unknown[] = [];
  const view = (target: { workspacePath?: string; workspaceIdentity?: string }) => {
    const projectKey = target.workspaceIdentity?.trim() || target.workspacePath;
    return { path: "/storage/subagent-limits.json", file, invalid: false, ...(projectKey ? { projectKey } : {}), effective: limits.resolveSubagentPolicy(file, projectKey ?? "") };
  };
  return {
    saves,
    service: {
      getSubagentLimits: async (target: { workspacePath?: string; workspaceIdentity?: string }) => view(target),
      saveSubagentLimits: async (params: { workspacePath?: string; workspaceIdentity?: string; save: Parameters<typeof limits.applySubagentLimitsSave>[1] }) => {
        saves.push(params.save);
        const applied = limits.applySubagentLimitsSave(file, params.save);
        if (!applied.ok) throw new Error(applied.message);
        file = applied.file;
        return view(params);
      },
    },
  };
}

async function mount() {
  const fake = fakeService();
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  await act(async () => {
    createRoot(container).render(
      createElement(
        IntlProvider as never,
        null,
        createElement(
          ServiceProvider as never,
          { services: { agentCustomizationService: fake.service } },
          createElement(SubagentLimitsSettings, { workspacePath: "/p/a" }),
        ),
      ),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  return { container, fake };
}

const setValue = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
const click = (element: Element) =>
  act(async () => {
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
const buttonsLabelled = (container: Element, text: string) => [...container.querySelectorAll("button")].filter((button) => button.textContent?.trim() === text);

test("the global default and this project's override are both offered, the project starting on Global", async () => {
  const { container } = await mount();
  assert.match(container.textContent ?? "", /Subagents \(all projects\)/);
  assert.match(container.textContent ?? "", /Subagents \(this project\)/);
  assert.equal(container.querySelector("[data-testid='subagent-limits-tag']")?.textContent, "Global");
});

test("saving a count for the project stores it, tags it Custom, and Reset returns it to Global", async () => {
  const { container, fake } = await mount();
  const inputs = [...container.querySelectorAll<HTMLInputElement>("input[type='number']")];
  assert.equal(inputs.length, 2, "one count per scope");
  await setValue(inputs[1]!, "3");
  await click(buttonsLabelled(container, "Save")[1]!);
  assert.deepEqual(fake.saves.at(-1), { scope: "project", projectKey: "/p/a", value: { maxConcurrent: 3 } });
  assert.equal(container.querySelector("[data-testid='subagent-limits-tag']")?.textContent, "Custom");
  await click(buttonsLabelled(container, "Reset")[0]!);
  assert.deepEqual(fake.saves.at(-1), { scope: "project", projectKey: "/p/a", value: null });
  assert.equal(container.querySelector("[data-testid='subagent-limits-tag']")?.textContent, "Global");
});

test("a count outside 1 to 16 cannot be saved", async () => {
  const { container, fake } = await mount();
  const input = container.querySelectorAll<HTMLInputElement>("input[type='number']")[0]!;
  await setValue(input, "17");
  assert.equal(buttonsLabelled(container, "Save")[0]!.disabled, true);
  await setValue(input, "0");
  assert.equal(buttonsLabelled(container, "Save")[0]!.disabled, true);
  assert.equal(fake.saves.length, 0);
  await setValue(input, "16");
  assert.equal(buttonsLabelled(container, "Save")[0]!.disabled, false);
});
