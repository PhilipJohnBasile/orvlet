// specs/prompt-suggestions.md, "From connected apps". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/connectedAppPromptSuggestionsRow873.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, ISettingService } from "@orvlet/services";
import type { AppSettings, AppleConnectorsStatus, IPlatformService } from "@orvlet/shared";
import { ServiceProvider } from "@/hooks/useServices.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { mcpConnectorPromptSuggestions } from "../src/v4/composer/connectedAppPromptSuggestions.js";
import { ProjectPromptSuggestions } from "../src/v4/composer/ProjectPromptSuggestions.js";
import { STARTER_PROMPTS } from "../src/v4/composer/starterPrompts.js";

const CALENDAR = "Summarize today's Calendar events and highlight anything I should prepare for";
const REMINDERS = "Show my overdue Reminders and suggest how to prioritize them";
const mcpText = (name: string) =>
  `Show what the "${name}" connector can do and suggest a useful first step for this project`;

test("MCP connector prompts: connected or idle servers only, sorted, sanitized and bounded", () => {
  assert.deepEqual(
    mcpConnectorPromptSuggestions({
      zed: { status: "connected" },
      alpha: { status: "disconnected" },
      failed: { status: "failed" },
      blocked: { status: "untrusted" },
      off: { status: "disabled" },
      busy: { status: "connecting" },
    }),
    [mcpText("alpha"), mcpText("zed")],
  );
  const [long] = mcpConnectorPromptSuggestions({ ["e\n\"x\"\u0007" + "y".repeat(100)]: { status: "connected" } });
  assert.ok(long);
  assert.doesNotMatch(long, /[\u0000-\u001f]/u);
  assert.match(long, /^Show what the "e 'x' y{50,}" connector/u);
  assert.ok(long.length < 200);
  assert.deepEqual(mcpConnectorPromptSuggestions({ "\u0007\u0008": { status: "connected" } }), []);
  assert.deepEqual(mcpConnectorPromptSuggestions(undefined), []);
  assert.deepEqual(mcpConnectorPromptSuggestions({}), []);
});

const granted = {
  supported: true,
  helperAvailable: true,
  usageDescriptionMissing: [],
  authorization: { calendar: "granted", reminders: "granted", contacts: "denied" },
} as unknown as AppleConnectorsStatus;

interface Options {
  settings?: Partial<AppSettings>;
  statuses?: Record<string, { status: string }>;
  apple?: AppleConnectorsStatus | "throw";
  mcpFails?: boolean;
  pending?: boolean;
  packageJson?: string;
}

function setup(options: Options = {}) {
  const calls = { mcp: [] as unknown[], apple: 0, checks: 0 };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const settings = { appleConnectorsEnabled: [], ...options.settings } as AppSettings;
  const services = {
    settingService: { get: async () => settings, update: async () => {} } as unknown as ISettingService,
    fileService: {
      checkFilesExist: async ({ paths }: { paths: string[] }) => {
        calls.checks += 1;
        return paths.map((path) => ({ path, exists: path.endsWith("/package.json") && options.packageJson !== undefined }));
      },
      readTextFile: async () => ({ content: options.packageJson ?? "", isBinary: false, truncated: false }),
    },
    mcpSyncService: {
      listWorkspaceMcpServerStatuses: async (params: unknown) => {
        calls.mcp.push(params);
        if (options.pending) await gate;
        if (options.mcpFails) throw new Error("status unavailable");
        return { statuses: options.statuses ?? {} };
      },
      // Connecting would be a contract violation of "status only".
      connectWorkspaceMcpServers: () => {
        throw new Error("must not connect");
      },
    },
    broadcastService: { send: async () => {} },
  } as unknown as IServiceAccessor;
  const platform = {
    syncAppSettings: () => {},
    getAppleConnectorsStatus: async () => {
      calls.apple += 1;
      if (options.apple === "throw") throw new Error("helper unavailable");
      return options.apple ?? ({ supported: false, helperAvailable: false, usageDescriptionMissing: [] } as AppleConnectorsStatus);
    },
  } as unknown as IPlatformService;
  return { services, platform, calls, release };
}

interface Props {
  workspacePath?: string;
  workspaceIdentity?: string;
  onPick?: (text: string) => void;
  uncommittedChanges?: number;
}

async function mount(t: TestContext, fixture: ReturnType<typeof setup>, props: Props = {}) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const render = (next: Props = props) =>
    act(async () =>
      root.render(
        <PlatformProvider platform={fixture.platform}>
          <ServiceProvider services={fixture.services}>
            <ProjectPromptSuggestions
              workspacePath={next.workspacePath ?? "/work/a"}
              workspaceIdentity={next.workspaceIdentity}
              uncommittedChanges={next.uncommittedChanges ?? 0}
              onPick={next.onPick ?? (() => {})}
            />
          </ServiceProvider>
        </PlatformProvider>,
      ),
    );
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await render();
  return { container, render };
}

const chips = (container: Element) =>
  [...container.querySelectorAll("[data-testid=project-prompt-suggestions] button")].map((button) => button.textContent);

test("mounted: Apple and MCP chips from status-only reads share the row with project chips under the four-chip cap", async (t) => {
  const picked: string[] = [];
  const fixture = setup({
    settings: { appleConnectorsEnabled: ["calendar", "reminders"] } as Partial<AppSettings>,
    apple: granted,
    statuses: { github: { status: "connected" }, linear: { status: "connected" } },
    packageJson: JSON.stringify({ scripts: { test: "x", lint: "y" } }),
  });
  const { container } = await mount(t, fixture, { uncommittedChanges: 3, onPick: (text) => picked.push(text) });
  const shown = chips(container);
  assert.equal(shown.length, 4);
  assert.equal(shown[0], "Review my 3 uncommitted changes and point out problems");
  assert.equal(shown[1], "Run `npm test` and fix any failing tests");
  assert.deepEqual(shown.slice(2), [CALENDAR, mcpText("github")], "one Apple, then one MCP chip");
  assert.deepEqual(fixture.calls.mcp, [{ workspacePath: "/work/a", mode: "status", timeoutRetry: false }]);
  assert.equal(fixture.calls.apple, 1);
  const calendarChip = [...container.querySelectorAll("button")].find((button) => button.textContent === CALENDAR);
  await act(async () => (calendarChip as HTMLButtonElement).click());
  assert.deepEqual(picked, [CALENDAR], "Use fills the composer text; nothing else is sent");
});

test("mounted: an Apple connector that is not enabled or not granted is not offered", async (t) => {
  const notEnabled = setup({ apple: granted, settings: { appleConnectorsEnabled: [] } as Partial<AppSettings> });
  const first = await mount(t, notEnabled);
  assert.ok(!chips(first.container).includes(CALENDAR));
  assert.equal(notEnabled.calls.apple, 0, "with no Apple connector enabled the status helper is not launched");
  const denied = setup({
    apple: { ...granted, authorization: { calendar: "denied", reminders: "notDetermined" } } as unknown as AppleConnectorsStatus,
    settings: { appleConnectorsEnabled: ["calendar", "reminders"] } as Partial<AppSettings>,
  });
  const second = await mount(t, denied);
  assert.ok(!chips(second.container).includes(CALENDAR) && !chips(second.container).includes(REMINDERS));
});

test("mounted: the explicit workspace identity reaches the status read; remote identities read and render nothing", async (t) => {
  const local = setup({ statuses: { s: { status: "connected" } } });
  await mount(t, local, { workspaceIdentity: " /work/a " });
  assert.deepEqual(local.calls.mcp, [{ workspacePath: "/work/a", workspaceIdentity: "/work/a", mode: "status", timeoutRetry: false }]);

  const remote = setup({
    apple: granted,
    statuses: { s: { status: "connected" } },
    settings: { appleConnectorsEnabled: ["calendar"] } as Partial<AppSettings>,
  });
  const other = await mount(t, remote, { workspaceIdentity: "ssh://host/work/a" });
  assert.deepEqual(chips(other.container), []);
  assert.equal(remote.calls.mcp.length + remote.calls.apple + remote.calls.checks, 0);
});

test("mounted: connectedApps off reads no app status; failed reads leave the project chips", async (t) => {
  const off = setup({
    settings: { promptSuggestions: { connectedApps: false }, appleConnectorsEnabled: ["calendar"] } as Partial<AppSettings>,
    apple: granted,
    statuses: { s: { status: "connected" } },
  });
  const first = await mount(t, off);
  assert.equal(off.calls.mcp.length + off.calls.apple, 0);
  assert.ok(!chips(first.container).some((chip) => chip === CALENDAR || chip?.includes("connector")));
  // The README project chip remains first; the starters fill the free slots of the same four-chip row.
  assert.deepEqual(chips(first.container), [
    "Write a README.md that explains what this project does and how to run it",
    ...STARTER_PROMPTS,
  ]);

  const failing = setup({ apple: "throw", mcpFails: true, settings: { appleConnectorsEnabled: ["calendar"] } as Partial<AppSettings> });
  const second = await mount(t, failing);
  assert.deepEqual(chips(second.container), [
    "Write a README.md that explains what this project does and how to run it",
    ...STARTER_PROMPTS,
  ]);
  assert.equal(failing.calls.mcp.length, 1, "a failed read is not retried");
});

test("mounted: a late result for the previous workspace is dropped and nothing is reread", async (t) => {
  const fixture = setup({ statuses: { s: { status: "connected" } }, pending: true });
  const { container, render } = await mount(t, fixture);
  assert.deepEqual(chips(container), [], "waits for every enabled source");
  await render({ workspacePath: "/work/b" });
  assert.equal(fixture.calls.mcp.length, 2);
  await act(async () => fixture.release());
  assert.ok(chips(container).includes(mcpText("s")));
  assert.equal(fixture.calls.mcp.length, 2, "no retry or polling");
});
