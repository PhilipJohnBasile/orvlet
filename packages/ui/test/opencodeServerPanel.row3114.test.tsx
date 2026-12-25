// Row 3114: Settings → Coding agents → OpenCode's existing server. Run with:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/opencodeServerPanel.row3114.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";
import type { OpenCodeServerCatalog, OpenCodeServerView } from "@orvlet/shared/opencode-server";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AgentRow } from "../src/settings/CodingAgentRow.js";

void testDom;

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

function agent(overrides: Partial<ExternalAgentListItem> = {}): ExternalAgentListItem {
  return {
    id: "opencode",
    title: "OpenCode",
    source: "builtIn",
    installed: true,
    commandLine: "/usr/local/bin/opencode acp",
    installHint: "npm install -g opencode-ai",
    env: [],
    protocol: "acp",
    openCodeServer: {
      configured: false,
      hasPassword: false,
      support: "unverified",
      message: "No OpenCode server is configured.",
      planAgent: "plan",
      defaultAgent: "build",
    },
    ...overrides,
  };
}

function catalog(): OpenCodeServerCatalog {
  return {
    version: "2.2.5",
    line: "2",
    providers: 1,
    models: [{ providerId: "anthropic", providerName: "Anthropic", id: "claude-sonnet-5", name: "Claude Sonnet 5" }],
    commands: [{ name: "init", description: "" }],
    skills: [{ name: "review", description: "" }],
    agents: [
      { id: "build", name: "build", mode: "primary" },
      { id: "plan", name: "plan", mode: "primary" },
    ],
    planAgentAvailable: true,
    buildAgentAvailable: true,
    refreshedAt: "2026-11-06T12:00:00.000Z",
    truncated: false,
  };
}

async function type(host: HTMLElement, testId: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  assert.ok(input, `missing ${testId}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    await pause();
  });
}

async function click(host: HTMLElement, testId: string) {
  const button = host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(button, `missing ${testId}`);
  assert.equal(button.disabled, false, `${testId} is enabled`);
  await act(async () => {
    button.click();
    await pause();
    await pause();
  });
}

test("an invalid URL never reaches the Host and the password field is write-only", async () => {
  const saves: Array<{ id: string; url: string; password?: string }> = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <OrvletIntlProvider>
        <AgentRow
          agent={agent()}
          busy={false}
          onOpenCodeServerSave={async (input) => {
            saves.push(input);
            return {
              status: {
                configured: true,
                url: input.url,
                hasPassword: Boolean(input.password),
                version: "2.2.5",
                line: "2",
                support: "supported",
                message: "OpenCode 2.2.5 is supported.",
                planAgent: "plan",
                defaultAgent: "build",
              },
            };
          }}
          onOpenCodeServerTest={async () => ({ status: agent().openCodeServer! })}
          onOpenCodeServerRefresh={async () => ({ status: agent().openCodeServer! })}
          onOpenCodeServerRemove={async () => ({ status: agent().openCodeServer! })}
        />
      </OrvletIntlProvider>,
    ),
  );
  try {
    assert.match(host.textContent ?? "", /Plan mode uses OpenCode's plan agent/u);
    assert.match(host.textContent ?? "", /OpenCode tasks use this existing server/u);
    const password = host.querySelector<HTMLInputElement>('[data-testid="settings-opencode-server-password"]');
    assert.equal(password?.type, "password");

    await type(host, "settings-opencode-server-url", "not a url");
    const save = host.querySelector<HTMLButtonElement>('[data-testid="settings-opencode-server-save"]');
    assert.equal(save?.disabled, true);
    assert.match(host.textContent ?? "", /not a valid URL/u);
    assert.equal(saves.length, 0);

    await type(host, "settings-opencode-server-url", "http://127.0.0.1:4096");
    await type(host, "settings-opencode-server-password", "secret");
    await click(host, "settings-opencode-server-save");
    assert.deepEqual(saves, [{ id: "opencode", url: "http://127.0.0.1:4096", password: "secret" }]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("a failed refresh keeps the last successful catalog and says so", async () => {
  const configured = agent({
    openCodeServer: {
      configured: true,
      url: "http://127.0.0.1:4096",
      hasPassword: true,
      version: "2.2.5",
      line: "2",
      support: "supported",
      message: "OpenCode 2.2.5 is supported.",
      planAgent: "plan",
      defaultAgent: "build",
    },
  });
  const retained = catalog();
  let refreshed = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <OrvletIntlProvider>
        <AgentRow
          agent={configured}
          busy={false}
          onOpenCodeServerSave={async () => ({ status: configured.openCodeServer! })}
          onOpenCodeServerTest={async () => ({ status: configured.openCodeServer! })}
          onOpenCodeServerRefresh={async () => {
            refreshed += 1;
            return {
              status: configured.openCodeServer!,
              catalog: retained,
              refreshError: "The OpenCode server answered 500 for /api/command.",
            } satisfies OpenCodeServerView;
          }}
          onOpenCodeServerRemove={async () => ({ status: configured.openCodeServer! })}
        />
      </OrvletIntlProvider>,
    ),
  );
  try {
    const savedPassword = host.querySelector<HTMLInputElement>('[data-testid="settings-opencode-server-password"]');
    assert.match(savedPassword?.placeholder ?? "", /A password is saved/u);
    await click(host, "settings-opencode-server-refresh");
    assert.equal(refreshed, 1);
    assert.match(host.textContent ?? "", /1 providers, 1 models, 1 commands, 1 skills, 2 agents/u);
    assert.match(host.textContent ?? "", /the last successful catalog is still shown/u);
    assert.match(host.textContent ?? "", /answered 500/u);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("an unsupported version disables refresh and shows the gate", async () => {
  const blocked = agent({
    openCodeServer: {
      configured: true,
      url: "http://127.0.0.1:4096",
      hasPassword: false,
      version: "1.14.18",
      support: "unsupported",
      message: "OpenCode 1.14.18 is older than 1.14.19; update the server before connecting.",
      planAgent: "plan",
      defaultAgent: "build",
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <OrvletIntlProvider>
        <AgentRow
          agent={blocked}
          busy={false}
          onOpenCodeServerSave={async () => ({ status: blocked.openCodeServer! })}
          onOpenCodeServerTest={async () => ({ status: blocked.openCodeServer! })}
          onOpenCodeServerRefresh={async () => ({ status: blocked.openCodeServer! })}
          onOpenCodeServerRemove={async () => ({ status: blocked.openCodeServer! })}
        />
      </OrvletIntlProvider>,
    ),
  );
  try {
    assert.match(host.textContent ?? "", /older than 1\.14\.19/u);
    const refresh = host.querySelector<HTMLButtonElement>('[data-testid="settings-opencode-server-refresh"]');
    assert.equal(refresh?.disabled, true);
    const badge = host.querySelector('[data-testid="settings-opencode-server-status"]');
    assert.ok(badge);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
