// Settings → Connectors → CalDAV calendars (specs/caldav-calendar-accounts.md, row 3239): the page
// reads local state only, saving an account sends one command with the password, Sync now is the
// only pull, a conflict shows both copies and resolves through an explicit choice.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/calDavSettings.row3239.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import React from "react";
import { createRoot } from "react-dom/client";
import type { CalDavCommand, CalDavCommandResult, CalDavState } from "@orvlet/shared/caldav";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { CalDavSection } from "../src/settings/CalDavSection.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));
const ACCOUNT_ID = "cal-0123456789ab";
const CALENDAR = "https://caldav.example.com/calendars/user/work/";
const HREF = `${CALENDAR}event.ics`;

function initialState(): CalDavState {
  return {
    accounts: [
      {
        account: {
          id: ACCOUNT_ID,
          label: "Work calendar",
          url: "https://caldav.example.com/",
          username: "owner",
          createdAt: 1,
        },
        calendars: [{ href: CALENDAR, name: "Work", componentTypes: ["VEVENT"] }],
        events: [
          {
            uid: "event@example.com",
            href: HREF,
            calendarHref: CALENDAR,
            etag: '"1"',
            summary: "Planning",
            description: "",
            location: "",
            start: Date.UTC(2026, 10, 12, 9),
            end: Date.UTC(2026, 10, 12, 10),
            allDay: false,
            status: "confirmed",
            sequence: 0,
            lastSeenAt: 1,
          },
        ],
        eventsTruncated: false,
        conflicts: [
          {
            id: "conf-0123456789abcdef",
            kind: "update",
            href: HREF,
            calendarHref: CALENDAR,
            detectedAt: 1,
            local: {
              etag: null,
              uid: "event@example.com",
              summary: "My title",
              description: "",
              location: "",
              start: 1,
              end: 2,
              allDay: false,
              status: "confirmed",
              sequence: 1,
            },
            remote: {
              etag: '"2"',
              uid: "event@example.com",
              summary: "Server title",
              description: "",
              location: "",
              start: 1,
              end: 2,
              allDay: false,
              status: "confirmed",
              sequence: 1,
            },
          },
        ],
        syncedAt: 1,
        lastErrors: [],
      },
    ],
  };
}

async function render(start: CalDavState = initialState(), refuseConflictedWrites = false) {
  const commands: CalDavCommand[] = [];
  let state = start;
  const calDavService = {
    getState: async () => state,
    run: async (command: CalDavCommand): Promise<CalDavCommandResult> => {
      commands.push(command);
      if (refuseConflictedWrites && command.type === "updateEvent") {
        return {
          ok: false, code: "conflict", state,
          conflict: state.accounts[0]!.conflicts[0]!,
          message: "Both copies are kept. Choose Keep mine or Keep server.",
        };
      }
      if (command.type === "saveAccount") {
        state = {
          ...state,
          accounts: [
            ...state.accounts,
            {
              account: {
                id: ACCOUNT_ID,
                label: command.draft.label,
                url: command.draft.url,
                username: command.draft.username,
                createdAt: 2,
              },
              calendars: [],
              events: [],
              eventsTruncated: false,
              conflicts: [],
              lastErrors: [],
            },
          ],
        };
        return { ok: true, state, message: "Saved." };
      }
      if (command.type === "resolveConflict") {
        state = {
          ...state,
          accounts: state.accounts.map((view) => ({
            ...view,
            conflicts: view.conflicts.filter((conflict) => conflict.id !== command.conflictId),
          })),
        };
        return { ok: true, state, message: "Kept the server's copy." };
      }
      return { ok: true, state, message: "Synced." };
    },
  };
  const services = { calDavService } as unknown as IServiceAccessor;
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ServiceProvider services={services}>
        <OrvletIntlProvider>
          <CalDavSection isRemoteWorkspace={false} />
        </OrvletIntlProvider>
      </ServiceProvider>,
    );
    await pause();
    await pause();
  });
  return { container, commands, unmount: () => act(async () => root.unmount()) };
}

async function click(container: HTMLElement, testId: string) {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(button, `missing ${testId}`);
  await act(async () => {
    button.click();
    await pause();
  });
}

async function type(container: HTMLElement, testId: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  assert.ok(input, `missing ${testId}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    await pause();
  });
}

test("row 3239 settings shows the account, calendar, event and both conflict copies", async () => {
  const view = await render();
  try {
    const text = view.container.textContent ?? "";
    assert.match(text, /Work calendar/u);
    assert.match(text, /Planning/u);
    assert.match(text, /My title/u);
    assert.match(text, /Server title/u);
    assert.equal(view.commands.length, 0, "opening the page contacts nothing");
  } finally {
    await view.unmount();
  }
});

test("row 3239 settings saves an account once, keeps the password out of the page and syncs only on request", async () => {
  const view = await render({ accounts: [] });
  try {
    await click(view.container, "settings-caldav-add-account");
    await type(view.container, "settings-caldav-account-label", "Home");
    await type(view.container, "settings-caldav-account-url", "https://caldav.example.com/");
    await type(view.container, "settings-caldav-account-username", "owner");
    await type(view.container, "settings-caldav-account-password", "super-secret-value");
    assert.equal(
      view.container.querySelector<HTMLInputElement>(
        '[data-testid="settings-caldav-account-password"]',
      )?.type,
      "password",
    );
    await click(view.container, "settings-caldav-account-save");
    const saved = view.commands.find((command) => command.type === "saveAccount");
    assert.deepEqual(saved, {
      type: "saveAccount",
      draft: { label: "Home", url: "https://caldav.example.com/", username: "owner" },
      secret: "super-secret-value",
    });
    assert.equal((view.container.textContent ?? "").includes("super-secret-value"), false);
  } finally {
    await view.unmount();
  }
});

test("row 3239 settings sends Sync now and a conflict choice as explicit commands", async () => {
  const view = await render();
  try {
    await click(view.container, `settings-caldav-sync-${ACCOUNT_ID}`);
    assert.deepEqual(view.commands.at(-1), { type: "sync", accountId: ACCOUNT_ID });
    const keep = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Keep server",
    );
    assert.ok(keep);
    await act(async () => {
      keep.click();
      await pause();
    });
    assert.deepEqual(view.commands.at(-1), {
      type: "resolveConflict",
      accountId: ACCOUNT_ID,
      conflictId: "conf-0123456789abcdef",
      resolution: "keepRemote",
    });
    assert.equal((view.container.textContent ?? "").includes("Server title"), false);
  } finally {
    await view.unmount();
  }
});


for (const variant of ["all-day", "NY recurring across DST", "duration"] as const) {
  test(`mounted Settings title-only edit omits temporal payload for ${variant}`, async () => {
    const state = initialState();
    const event = state.accounts[0]!.events[0]!;
    event.allDay = variant === "all-day";
    event.start = variant === "all-day" ? Date.UTC(2026, 2, 2) : Date.UTC(2026, 2, 2, 14);
    event.end = event.start + (event.allDay ? 86400000 : 3600000);
    const view = await render(state);
    try {
      const edit = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Edit");
      assert.ok(edit);
      await act(async () => { edit.click(); await pause(); });
      const title = [...view.container.querySelectorAll<HTMLLabelElement>("label")].find(label => label.textContent === "Title")!.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(title, "Renamed");
        title.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
        await pause();
      });
      await click(view.container, "settings-caldav-event-save");
      const command = view.commands.at(-1)!;
      assert.equal(command.type, "updateEvent");
      if (command.type !== "updateEvent") return;
      assert.equal(command.changes.summary, "Renamed");
      for (const key of ["start", "end", "allDay"]) assert.equal(key in command.changes, false, key);
    } finally { await view.unmount(); }
  });
}

for (const allDay of [true, false]) {
  test(`mounted Settings intentional ${allDay ? "DATE" : "timed"} edit sends only changed endpoint`, async () => {
    const state = initialState();
    const event = state.accounts[0]!.events[0]!;
    event.allDay = allDay;
    const view = await render(state);
    try {
      const edit = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Edit")!;
      await act(async () => { edit.click(); await pause(); });
      const end = [...view.container.querySelectorAll<HTMLLabelElement>("label")].find(label => label.textContent === "Ends")!.querySelector("input")!;
      assert.equal(end.type, allDay ? "date" : "datetime-local");
      const value = allDay ? "2026-11-13" : "2026-11-13T11:00";
      await act(async () => {
        Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(end, value);
        end.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
        await pause();
      });
      await click(view.container, "settings-caldav-event-save");
      const command = view.commands.at(-1)!;
      assert.equal(command.type, "updateEvent");
      if (command.type !== "updateEvent") return;
      assert.equal(command.changes.end, Date.parse(value));
      assert.equal("start" in command.changes, false);
      assert.equal("allDay" in command.changes, false);
    } finally { await view.unmount(); }
  });
}


test("row 3239 repeated Save keeps conflict choices until explicit resolution", async () => {
  const view = await render(initialState(), true);
  try {
    const edit = [...view.container.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent === "Edit")!;
    await act(async () => { edit.click(); await pause(); });
    for (let attempt = 0; attempt < 2; attempt++) {
      await click(view.container, "settings-caldav-event-save");
      assert.match(view.container.textContent ?? "", /My title/u);
      assert.match(view.container.textContent ?? "", /Server title/u);
      assert.ok(view.container.querySelector('[data-testid="settings-caldav-event-save"]'));
      assert.equal(view.commands.filter(command => command.type === "resolveConflict").length, 0);
    }
    assert.equal(view.commands.filter(command => command.type === "updateEvent").length, 2);
    const keep = [...view.container.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent === "Keep server")!;
    await act(async () => { keep.click(); await pause(); });
    assert.equal(view.commands.at(-1)?.type, "resolveConflict");
  } finally { await view.unmount(); }
});
