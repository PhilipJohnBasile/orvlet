// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/roomSchedulesPanel.test.ts
// specs/bot-rooms.md "Scheduled room work": the rail panel lists schedules, adds one (target,
// minutes, prompt), toggles it and removes it through the change callback.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import type { TeamRoomChange, TeamRoomView } from "../../services/src/team/teamRooms.ts";

const room: TeamRoomView = {
  id: "r1",
  slug: "ops",
  channel: "#ops",
  title: "Ops",
  archived: false,
  members: [{ profileId: "custom:coder", name: "coder", alias: "c" }],
  documents: [],
  references: [],
  roles: [{ id: "ro1", name: "triage" }],
  schedules: [{ id: "sc1", everyMinutes: 60, to: "coder", prompt: "check the build", enabled: true }],
  messages: [],
};

test("the schedules panel adds, toggles and removes scheduled work", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost", pretendToBeVisual: true });
  class InertResizeObserver { observe() {} unobserve() {} disconnect() {} }
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = [
    "window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLButtonElement",
    "HTMLSelectElement", "Node", "Element", "DocumentFragment", "Event", "CustomEvent", "MouseEvent",
    "KeyboardEvent", "FocusEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame",
    "cancelAnimationFrame", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "ResizeObserver" ? InertResizeObserver : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.hasPointerCapture = () => false;
  const { createRoot } = await import("react-dom/client");
  const { RoomSchedulesPanel } = await import("../src/work-chat/RoomSchedulesPanel.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const doc = dom.window.document;
  const changes: TeamRoomChange[] = [];
  const type = async (label: string, value: string) => {
    const input = doc.querySelector(`[aria-label="${label}"]`) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  try {
    await act(async () => root.render(createElement(RoomSchedulesPanel, { room, pending: false, onChange: (change: TeamRoomChange) => changes.push(change) })));
    assert.equal(doc.querySelectorAll('[data-testid="room-schedule"]').length, 1);
    assert.match(doc.querySelector('[data-testid="room-schedule"]')!.textContent ?? "", /Every 60 min · @coder/u);
    const target = doc.querySelector('[aria-label="Schedule target"]') as HTMLElement;
    await act(async () => {
      target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const targetOptions = [...doc.querySelectorAll<HTMLElement>('[role="option"]')];
    assert.deepEqual(targetOptions.map((option) => option.textContent?.trim()), ["@c", "@triage"]);
    await act(async () => {
      target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    const add = [...doc.querySelectorAll("button")].find((button) => button.textContent === "Add schedule")!;
    assert.equal(add.disabled, true, "needs a prompt");
    await type("Schedule prompt", "  nightly summary ");
    await type("Every minutes", "2");
    assert.equal(add.disabled, true, "under five minutes is refused in the form");
    await type("Every minutes", "120");
    await act(async () => {
      target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const triageOption = [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.textContent?.trim() === "@triage",
    );
    assert.ok(triageOption, "@triage option");
    await act(async () => {
      triageOption.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => add.click());
    assert.deepEqual(changes.pop(), {
      kind: "schedule",
      roomId: "r1",
      schedule: { everyMinutes: 120, to: "triage", prompt: "nightly summary", enabled: true },
    });

    const toggle = doc.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => toggle.click());
    assert.deepEqual(changes.pop(), {
      kind: "schedule",
      roomId: "r1",
      schedule: { id: "sc1", everyMinutes: 60, to: "coder", prompt: "check the build", enabled: false },
    });
    const remove = [...doc.querySelectorAll("button")].find((button) => button.textContent === "Remove")!;
    await act(async () => remove.click());
    assert.deepEqual(changes.pop(), { kind: "scheduleRemoved", roomId: "r1", scheduleId: "sc1" });
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globals[name];
    }
  }
});
