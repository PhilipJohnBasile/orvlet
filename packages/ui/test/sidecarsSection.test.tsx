// specs/sidecars.md, "Settings → Sidecars". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidecarsSection.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, SidecarsCommand, SidecarsState } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SidecarsSection } from "../src/settings/SidecarsSection.js";
import { sidecarFormToDefinition, newSidecarForm } from "../src/settings/sidecarForm.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};
const query = (testId: string) => testDom.window.document.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
async function click(testId: string) {
  const element = query(testId);
  assert.ok(element, `missing ${testId}`);
  await act(async () => {
    element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}
async function type(testId: string, value: string) {
  const element = query(testId) as HTMLInputElement | HTMLTextAreaElement | null;
  assert.ok(element, `missing ${testId}`);
  const prototype = element.tagName === "TEXTAREA" ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

const RUNNING: SidecarsState = {
  sidecars: [
    {
      definition: { id: "ci", name: "CI watcher", command: "/usr/local/bin/ci-watch", args: ["--feed", "builds"], env: {}, enabled: true, kind: "service", restart: "on-failure" },
      status: "running",
      pid: 4242,
      startedAt: 1,
      restarts: 1,
      logs: ["watching builds", "[stderr] slow feed"],
    },
  ],
};

test("lists sidecars, shows output, saves a new one and stops one through runSidecarsCommand", async () => {
  const commands: SidecarsCommand[] = [];
  let state = RUNNING;
  const platform = {
    getSidecarsState: async () => state,
    onSidecarsStateChanged: () => () => {},
    runSidecarsCommand: async (command: SidecarsCommand) => {
      commands.push(command);
      if (command.type === "save") {
        state = { sidecars: [...state.sidecars, { definition: command.sidecar, status: "running", restarts: 0, logs: [] }] };
      }
      return { ok: true as const, state };
    },
  } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <SidecarsSection />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  const row = query("settings-sidecar");
  assert.equal(row?.getAttribute("data-sidecar-status"), "running");
  assert.match(row?.textContent ?? "", /CI watcher/);
  assert.match(row?.textContent ?? "", /pid 4242/);
  await click("settings-sidecar-logs");
  assert.match(query("settings-sidecar-output")?.textContent ?? "", /watching builds\n\[stderr\] slow feed/);
  await click("settings-sidecar-stop");
  assert.deepEqual(commands.at(-1), { type: "stop", id: "ci" });

  await click("settings-sidecars-add");
  await type("settings-sidecar-form-name", "Nightly report");
  await type("settings-sidecar-form-command", "relative/path");
  await click("settings-sidecar-form-save");
  assert.match(query("settings-sidecar-form-problem")?.textContent ?? "", /Program: Must be an absolute path/);
  await type("settings-sidecar-form-command", "/usr/local/bin/report");
  await type("settings-sidecar-form-args", "--since\nyesterday");
  await type("settings-sidecar-form-env", "REPORT_FORMAT=markdown");
  await click("settings-sidecar-form-save");
  const save = commands.at(-1);
  assert.equal(save?.type, "save");
  assert.deepEqual(save?.type === "save" ? { ...save.sidecar, id: "x" } : null, {
    id: "x",
    name: "Nightly report",
    command: "/usr/local/bin/report",
    args: ["--since", "yesterday"],
    env: { REPORT_FORMAT: "markdown" },
    enabled: true,
    kind: "service",
    restart: "on-failure",
  });
  assert.equal(testDom.window.document.querySelectorAll('[data-testid="settings-sidecar"]').length, 2);
  await act(async () => root.unmount());
});

test("the form refuses reserved variables and a scheduled sidecar without five cron fields", () => {
  const reserved = sidecarFormToDefinition({ ...newSidecarForm("a"), name: "x", command: "/bin/echo", env: "PATH=/tmp" });
  assert.equal(reserved.ok, false);
  const schedule = sidecarFormToDefinition({ ...newSidecarForm("a"), name: "x", command: "/bin/echo", kind: "scheduled", schedule: "every day" });
  assert.equal(schedule.ok, false);
  const good = sidecarFormToDefinition({ ...newSidecarForm("a"), name: "x", command: "/bin/echo", kind: "scheduled", schedule: "30 2 * * *" });
  assert.equal(good.ok && good.definition.schedule, "30 2 * * *");
});
