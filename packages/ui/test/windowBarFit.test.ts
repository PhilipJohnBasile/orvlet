// DESIGN.md "Shell and pages" ("Window bar fit"): status pills give way before any window bar control is clipped
// (2026-12-13 Electron pass: at 1280px the Chat half of Chat | Code or the Terminal button was cut off).
// JSDOM has no layout, so the bar's widths are modelled from which pills are hidden.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { fitWindowBar } from "../src/app-shell/useWindowBarFit.js";

const document = testDom.window.document;

function bar({
  width,
  controls,
  pills,
  title = "",
  titleWidth,
}: {
  width: number;
  controls: number;
  pills: Record<string, { order: number; width: number }>;
  title?: string;
  titleWidth?: (free: number) => number;
}) {
  const header = document.createElement("header");
  const titleSlot = document.createElement("div");
  titleSlot.setAttribute("data-window-bar-title", "");
  titleSlot.textContent = title;
  header.append(titleSlot);
  const elements = Object.entries(pills).map(([name, pill]) => {
    const element = document.createElement("span");
    element.setAttribute("data-window-bar-collapse", String(pill.order));
    element.dataset.name = name;
    header.append(element);
    return { element, width: pill.width };
  });
  const content = () =>
    controls + elements.reduce((sum, pill) => sum + (pill.element.hidden ? 0 : pill.width), 0);
  Object.defineProperty(header, "clientWidth", { configurable: true, get: () => width });
  Object.defineProperty(header, "scrollWidth", { configurable: true, get: () => Math.max(width, content()) });
  titleSlot.getBoundingClientRect = () =>
    ({ width: (titleWidth ?? ((free) => free))(Math.max(0, width - content())) }) as DOMRect;
  const hidden = () => elements.filter((pill) => pill.element.hidden).map((pill) => pill.element.dataset.name);
  return { header, hidden };
}

test("a bar that fits keeps every status pill", () => {
  const { header, hidden } = bar({ width: 1600, controls: 600, pills: { fidelity: { order: 1, width: 180 }, power: { order: 2, width: 330 } } });
  assert.equal(fitWindowBar(header), 0);
  assert.deepEqual(hidden(), []);
});

test("the terminal-fidelity badge gives way before the power pill", () => {
  const { header, hidden } = bar({ width: 1016, controls: 600, pills: { power: { order: 2, width: 330 }, fidelity: { order: 1, width: 180 } } });
  assert.equal(fitWindowBar(header), 1);
  assert.deepEqual(hidden(), ["fidelity"]);
});

test("both pills give way when the controls alone need the room", () => {
  const { header, hidden } = bar({ width: 800, controls: 600, pills: { power: { order: 2, width: 330 }, fidelity: { order: 1, width: 180 } } });
  assert.equal(fitWindowBar(header), 2);
  assert.deepEqual(hidden().sort(), ["fidelity", "power"]);
});

test("a task breadcrumb keeps at least 160px before pills stay", () => {
  const { header, hidden } = bar({
    width: 1016,
    controls: 600,
    title: "project / Hello.",
    pills: { power: { order: 2, width: 330 }, fidelity: { order: 1, width: 180 } },
  });
  // With only the fidelity badge hidden the title would get 86px, so the power pill gives way too.
  assert.equal(fitWindowBar(header), 2);
  assert.deepEqual(hidden().sort(), ["fidelity", "power"]);
});

test("fitting again after the bar widens shows the pills again", () => {
  let width = 800;
  const model = bar({ width: 0, controls: 600, pills: { fidelity: { order: 1, width: 180 }, power: { order: 2, width: 330 } } });
  Object.defineProperty(model.header, "clientWidth", { get: () => width });
  Object.defineProperty(model.header, "scrollWidth", {
    get: () =>
      Math.max(
        width,
        600 +
          Array.from(model.header.querySelectorAll<HTMLElement>("[data-window-bar-collapse]")).reduce(
            (sum, element) => sum + (element.hidden ? 0 : element.dataset.name === "power" ? 330 : 180),
            0,
          ),
      ),
  });
  assert.equal(fitWindowBar(model.header), 2);
  width = 1600;
  assert.equal(fitWindowBar(model.header), 0);
  assert.deepEqual(model.hidden(), []);
});

// Ledger rows 3406 (power/fleet pill) and 3394 (terminal-fidelity badge), and the 2026-12-13 Electron pass at 800px:
// with a task open and the sidebar hidden, the breadcrumb got 86px after both pills had gone. The Council drawer
// toggle (order 3) gives way next; the drawer stays in More.
test("at 800px with a task open the Council toggle gives way after both pills so the breadcrumb keeps 160px", () => {
  const { header, hidden } = bar({
    width: 800,
    // 800 - 86px title - 84px Council toggle: what the rest of the bar used in the Electron pass.
    controls: 630,
    title: "project / Hello.",
    pills: {
      power: { order: 2, width: 325 },
      fidelity: { order: 1, width: 178 },
      council: { order: 3, width: 84 },
    },
  });
  const more = document.createElement("button");
  more.dataset.windowBarCouncilAccess = "true";
  more.getBoundingClientRect = () => ({ width: 32, height: 32 }) as DOMRect;
  header.append(more);
  assert.equal(fitWindowBar(header), 3);
  assert.deepEqual(hidden().sort(), ["council", "fidelity", "power"]);
});

test("the Council drawer stays reachable when More is missing, hidden or has no Council action", () => {
  const { header, hidden } = bar({
    width: 1121, controls: 952, title: "workspace / thread",
    pills: { council: { order: 3, width: 84 } },
  });
  const more = document.createElement("button");
  more.getBoundingClientRect = () => ({ width: 32, height: 32 }) as DOMRect;
  assert.equal(fitWindowBar(header), 0, "narrow remote bar without More");
  header.append(more);
  assert.equal(fitWindowBar(header), 0, "More has no drawer entry");
  more.dataset.windowBarCouncilAccess = "true";
  assert.equal(fitWindowBar(header), 1, "visible fallback");
  header.setAttribute("aria-hidden", "true");
  assert.equal(fitWindowBar(header), 1, "opening a menu must not change toolbar geometry");
  header.removeAttribute("aria-hidden");
  more.getBoundingClientRect = () => ({ width: 0, height: 0 }) as DOMRect;
  assert.equal(fitWindowBar(header), 0, "wide header after resizing");
  assert.deepEqual(hidden(), []);
});

test("the Council toggle stays while the pills alone free enough room for the breadcrumb", () => {
  const { header, hidden } = bar({
    width: 1016,
    controls: 600,
    title: "project / Hello.",
    pills: {
      power: { order: 2, width: 200 },
      fidelity: { order: 1, width: 178 },
      council: { order: 3, width: 84 },
    },
  });
  // Without the fidelity badge the title gets 1016 - 600 - 200 - 84 = 132px; without the power pill too, 332px.
  assert.equal(fitWindowBar(header), 2);
  assert.deepEqual(hidden().sort(), ["fidelity", "power"]);
});

test("a draft bar (no breadcrumb) that fits keeps the Council toggle even when narrow", () => {
  const { header, hidden } = bar({
    width: 536,
    controls: 420,
    pills: {
      power: { order: 2, width: 325 },
      fidelity: { order: 1, width: 178 },
      council: { order: 3, width: 84 },
    },
  });
  assert.equal(fitWindowBar(header), 2);
  assert.deepEqual(hidden().sort(), ["fidelity", "power"]);
});

test("the shipped collapse orders: fidelity badge 1, power pill 2, Council toggle 3", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(
    new URL("../src/workbench-council/WorkspaceCouncilHeaderSlot.tsx", import.meta.url),
    "utf8",
  );
  const orderBefore = (marker: string) => {
    const index = source.indexOf(marker);
    assert.ok(index > 0, `${marker} is rendered`);
    const attribute = source.lastIndexOf('data-window-bar-collapse="', index);
    return source.slice(attribute + 'data-window-bar-collapse="'.length, attribute + 'data-window-bar-collapse="'.length + 1);
  };
  assert.equal(orderBefore("<TerminalFidelityBadge"), "1");
  assert.equal(orderBefore("<PowerAndFleetStatusPill"), "2");
  assert.equal(orderBefore('data-testid="workspace-council-drawer-toggle"'), "3");
});
