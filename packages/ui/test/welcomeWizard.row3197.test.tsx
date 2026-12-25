// Run with: pnpm exec tsx --test packages/ui/test/welcomeWizard.row3197.test.tsx
// Row 3197 (specs/onboarding.md, "Welcome wizard"): the readiness rows tell installed agents
// from missing ones and offer the exact sign-in/install command to a prefilled terminal; project
// discovery selects only 30-day projects by default; the import reports its bounded result; and
// Skip closes without importing.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TerminalAgentListItem } from "@orvlet/shared/agent-launcher-extras";
import type {
  WelcomeImportResult,
  WelcomeProject,
  WelcomeProjectDiscovery,
} from "@orvlet/shared/welcome-wizard";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { WelcomeWizard, type WelcomeWizardPort } from "../src/onboarding/WelcomeWizard.js";
import {
  addWelcomeTerminalListener,
  type WelcomeTerminalRequest,
} from "../src/onboarding/welcomeTerminalRequests.js";
import {
  buildWelcomeAgentStates,
  defaultWelcomeProjectSelection,
  sortWelcomeProjects,
} from "../src/onboarding/welcomeWizardState.js";

const NOW = Date.UTC(2026, 10, 6);
const DAY = 24 * 60 * 60 * 1_000;

function agent(
  id: string,
  title: string,
  command: string,
  installed: boolean,
  installHint: string,
): TerminalAgentListItem {
  return { id, title, command, installed, installHint };
}

const AGENTS: TerminalAgentListItem[] = [
  agent("claude-code", "Claude Code", "claude", true, "Install Claude Code"),
  agent("codex", "Codex", "codex", false, "Install Codex"),
  agent("pi", "Pi", "pi", false, "Install Pi"),
];

const GIT: WelcomeProject = {
  workspacePath: "/work/git-app",
  name: "git-app",
  isGitRepository: true,
  lastActivityMs: NOW - DAY,
  defaultSelected: true,
  sessionCount: 2,
  sources: [
    { source: "claude-code", sessionCount: 1 },
    { source: "codex", sessionCount: 1 },
  ],
};
const RECENT: WelcomeProject = {
  workspacePath: "/work/pi-app",
  name: "pi-app",
  isGitRepository: false,
  lastActivityMs: NOW - 2 * DAY,
  defaultSelected: true,
  sessionCount: 1,
  sources: [{ source: "pi", sessionCount: 1 }],
};
const OLD: WelcomeProject = {
  workspacePath: "/work/old-app",
  name: "old-app",
  isGitRepository: false,
  lastActivityMs: NOW - 60 * DAY,
  defaultSelected: false,
  sessionCount: 1,
  sources: [{ source: "claude-code", sessionCount: 1 }],
};

const DISCOVERY: WelcomeProjectDiscovery = {
  projects: [OLD, RECENT, GIT],
  missingRoots: [],
  scannedSessions: 4,
  unexaminedSessions: 0,
  unassignedSessions: 1,
};

const RESULT: WelcomeImportResult = {
  projects: [
    {
      workspacePath: GIT.workspacePath,
      imported: [
        {
          source: "claude-code",
          path: "/home/.claude/projects/-work-git-app/long.jsonl",
          taskId: "task-1",
          title: "Long conversation",
          messageCount: 200,
          entryCount: 200,
          truncated: true,
        },
      ],
      skipped: [],
      refused: [],
      truncatedSessions: 0,
    },
  ],
  unavailableProjects: [],
  importedCount: 1,
  skippedCount: 0,
  refusedCount: 0,
  messageCount: 200,
};

const byTestId = <T extends Element = HTMLElement>(id: string) =>
  testDom.window.document.querySelector<T & Element>(`[data-testid="${id}"]`);
async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function render(port: WelcomeWizardPort, onClose: () => void) {
  const container = testDom.window.document.getElementById("root")!;
  container.innerHTML = "";
  const root = createRoot(container);
  await act(async () =>
    root.render(
      React.createElement(
        OrvletIntlProvider,
        null,
        React.createElement(WelcomeWizard, { port, workspacePath: "/work/git-app", onClose }),
      ),
    ),
  );
  return root;
}

test("readiness rows distinguish installed and missing agents and offer their commands", () => {
  const states = buildWelcomeAgentStates(AGENTS);
  assert.deepEqual(
    states.map((state) => [state.id, state.installed, state.command]),
    [
      ["claude-code", true, "claude"],
      ["codex", false, "npm install -g @openai/codex"],
      ["pi", false, "npm install -g @earendil-works/pi-coding-agent"],
    ],
  );
  assert.match(states[0]?.loginHint ?? "", /never reads its credentials/u);
  const unknown = buildWelcomeAgentStates(null);
  assert.deepEqual(
    unknown.map((state) => state.readiness),
    ["unknown", "unknown", "unknown"],
    "a Host that cannot check agents never claims they are missing",
  );
});

test("the 30-day default selection and git-first order are pure and deterministic", () => {
  assert.deepEqual(defaultWelcomeProjectSelection(DISCOVERY), [
    RECENT.workspacePath,
    GIT.workspacePath,
  ]);
  assert.deepEqual(
    sortWelcomeProjects(DISCOVERY.projects).map((project) => project.name),
    ["git-app", "pi-app", "old-app"],
  );
});

test("the wizard checks agents, opens a prefilled terminal, imports the 30-day selection, and Skip closes", async () => {
  const requests: WelcomeTerminalRequest[] = [];
  const removeListener = addWelcomeTerminalListener((request) => requests.push(request));
  const importCalls: string[][] = [];
  const port: WelcomeWizardPort = {
    agentItems: AGENTS,
    agentLoading: false,
    agentError: null,
    onRefreshAgents: async () => undefined,
    discoverProjects: async () => DISCOVERY,
    importProjects: async (workspacePaths) => {
      importCalls.push(workspacePaths);
      return RESULT;
    },
    cancelImport: async () => undefined,
  };
  let closed = 0;
  const root = await render(port, () => {
    closed += 1;
  });
  try {
    assert.equal(byTestId("welcome-agent-claude-code")?.getAttribute("data-state"), "installed");
    assert.equal(byTestId("welcome-agent-codex")?.getAttribute("data-state"), "missing");
    assert.match(byTestId("welcome-agent-claude-code")?.textContent ?? "", /Sign in/u);

    await click(byTestId("welcome-agent-terminal-claude-code")!);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0], {
      cwd: "/work/git-app",
      title: "Claude Code",
      command: "claude",
      initialInput: "claude",
    });
    assert.match(
      byTestId("welcome-agent-terminal-message")?.textContent ?? "",
      /typed at the prompt/u,
    );

    await click(byTestId("welcome-agent-terminal-codex")!);
    assert.equal(requests[1]?.command, "npm install -g @openai/codex");

    await click(byTestId("welcome-agents-continue")!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    assert.equal(byTestId("welcome-project-/work/git-app") !== null, true);
    const olderCheckbox = byTestId<HTMLInputElement>("welcome-project-select-/work/old-app");
    const gitCheckbox = byTestId<HTMLInputElement>("welcome-project-select-/work/git-app");
    assert.equal(gitCheckbox?.checked, true, "30-day project selected by default");
    assert.equal(olderCheckbox?.checked, false, "older project not selected by default");
    assert.match(byTestId("welcome-projects-scanned")?.textContent ?? "", /Scanned 4 sessions/u);

    await click(byTestId("welcome-projects-import")!);
    assert.deepEqual(importCalls, [["/work/pi-app", "/work/git-app"]]);
    assert.match(
      byTestId("welcome-import-result")?.textContent ?? "",
      /Imported 1; skipped 0; refused 0/u,
    );
    assert.match(byTestId("welcome-import-truncated")?.textContent ?? "", /first 200 messages/u);

    await click(byTestId("welcome-wizard-skip")!);
    assert.equal(closed, 1);
  } finally {
    removeListener();
    await act(async () => root.unmount());
  }
});

test("Cancel import aborts the in-flight Host import and closes without waiting for it", async () => {
  const cancels: string[] = [];
  let requestedImportId = "";
  let finishImport: ((result: WelcomeImportResult) => void) | null = null;
  const port: WelcomeWizardPort = {
    agentItems: AGENTS,
    agentLoading: false,
    agentError: null,
    onRefreshAgents: async () => undefined,
    discoverProjects: async () => DISCOVERY,
    importProjects: (_workspacePaths, importId) => {
      requestedImportId = importId;
      return new Promise<WelcomeImportResult>((resolve) => {
        finishImport = resolve;
      });
    },
    cancelImport: async (importId) => {
      cancels.push(importId);
    },
  };
  let closed = 0;
  const root = await render(port, () => {
    closed += 1;
  });
  try {
    await click(byTestId("welcome-agents-continue")!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await click(byTestId("welcome-projects-import")!);
    assert.match(
      byTestId("welcome-import-in-progress")?.textContent ?? "",
      /Cancel import stops after the session in progress/u,
    );
    assert.equal(
      byTestId("welcome-wizard-skip")?.textContent,
      "Cancel import",
      "the close action becomes an explicit cancel while importing",
    );
    await click(byTestId("welcome-wizard-skip")!);
    assert.deepEqual(cancels, [requestedImportId], "the Host is asked to stop the same run");
    assert.equal(closed, 1);
    // The Host may report a partial result after the dialog closed; it must not reopen a result.
    await act(async () => {
      finishImport?.(RESULT);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(byTestId("welcome-import-result"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("unmounting the wizard (dialog X or Escape) cancels the in-flight import", async () => {
  const cancels: string[] = [];
  let requestedImportId = "";
  const port: WelcomeWizardPort = {
    agentItems: AGENTS,
    agentLoading: false,
    agentError: null,
    onRefreshAgents: async () => undefined,
    discoverProjects: async () => DISCOVERY,
    importProjects: (_workspacePaths, importId) => {
      requestedImportId = importId;
      return new Promise<WelcomeImportResult>(() => undefined);
    },
    cancelImport: async (importId) => {
      cancels.push(importId);
    },
  };
  const root = await render(port, () => undefined);
  await click(byTestId("welcome-agents-continue")!);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  await click(byTestId("welcome-projects-import")!);
  assert.ok(requestedImportId, "the import started with an id");
  await act(async () => root.unmount());
  assert.deepEqual(cancels, [requestedImportId], "closing the dialog aborts the run");
});

test("the wizard states the whole-import session bound before it starts", async () => {
  const largeDiscovery: WelcomeProjectDiscovery = {
    ...DISCOVERY,
    projects: [{ ...GIT, sessionCount: 250 }],
  };
  const port: WelcomeWizardPort = {
    agentItems: AGENTS,
    agentLoading: false,
    agentError: null,
    onRefreshAgents: async () => undefined,
    discoverProjects: async () => largeDiscovery,
    importProjects: async () => RESULT,
    cancelImport: async () => undefined,
  };
  const root = await render(port, () => undefined);
  try {
    await click(byTestId("welcome-agents-continue")!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    assert.match(
      byTestId("welcome-import-session-limit")?.textContent ?? "",
      /250 sessions are selected.*limited to 200 sessions/u,
    );
  } finally {
    await act(async () => root.unmount());
  }
});
