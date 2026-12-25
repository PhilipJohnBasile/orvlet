// Row 3400: external MCP `/server:skill` entries in the desktop `/` slash menu via `resolveSlashMenuSkills`.
import { testDom } from "./domGlobals.js";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService, OrvletSkillReferenceCatalogEntry } from "@orvlet/shared";
import { resolveSlashMenuSkills } from "@orvlet/shared/cli-and-ops/mcp-skill-slash-menu";
import type { LexicalChatInputHandle } from "../src/LexicalChatInput.js";
import { buildSlashApplyMentionPayload } from "../src/lib/slashApplyMentionPayload.js";
import { filterSkillsForProvider } from "../src/lib/skillSourceFilter.js";
import { parseMentionMarkdown } from "../src/mentions/mentionMarkdown.js";
import { mapSkillsToMentionItemsForTest } from "../src/mentions/providers/skillsMentionProvider.js";
import {
  buildSlashMenuSkillCatalog,
  isMcpSkillSuggestion,
  MCP_SKILL_SUGGESTION_ID_PREFIX,
  type SlashMenuSkillCandidate,
} from "../src/slashCommandHelpers.js";

Object.assign(globalThis, { React });
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|wav)(\?.*)?$/u.test(url)) {
      return {
        format: "module",
        source: `export default ${JSON.stringify(url)};`,
        shortCircuit: true,
      };
    }
    if (url.includes("@tanstack/react-virtual")) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function useVirtualizer(options) {
            const count = options?.count ?? 0;
            const items = Array.from({ length: count }, (_, index) => ({
              index,
              key: index,
              start: index * 34,
              size: 34,
            }));
            return {
              getVirtualItems: () => items,
              getTotalSize: () => count * 34,
              scrollToIndex: () => undefined,
              measureElement: () => undefined,
            };
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

function panel(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="prompt-suggestion-panel"]');
}

function option(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-option-id="${id}"]`);
}

test("buildSlashMenuSkillCatalog resolves local and external MCP /server:skill entries and quarantines collisions", () => {
  const candidates: SlashMenuSkillCandidate[] = [
    {
      id: "orvlet:workspace:/repo/.orvlet/skills/review/SKILL.md",
      name: "review",
      description: "Local workspace code review",
      path: "/repo/.orvlet/skills/review/SKILL.md",
      scope: "workspace",
    },
    {
      id: "orvlet:mcp:github:review:skill://github/review/SKILL.md",
      name: "review",
      qualifiedName: "github:review",
      mcpServer: "github",
      description: "GitHub PR review",
      path: "skill://github/review/SKILL.md",
      scope: "user",
    },
    // Intra-source colliding MCP entries must be quarantined by resolveSlashMenuSkills.
    {
      id: "orvlet:mcp:dup:lint:skill://dup/lint/a",
      name: "lint",
      qualifiedName: "dup:lint",
      mcpServer: "dup",
      description: "First duplicate",
      path: "skill://dup/lint/a",
      scope: "user",
    },
    {
      id: "orvlet:mcp:dup:lint:skill://dup/lint/b",
      name: "lint",
      qualifiedName: "dup:lint",
      mcpServer: "dup",
      description: "Second duplicate",
      path: "skill://dup/lint/b",
      scope: "user",
    },
    // Invalid server identifier must be rejected.
    {
      id: "orvlet:mcp:bad",
      name: "escape",
      qualifiedName: "../evil:escape",
      mcpServer: "../evil",
      description: "Traversal attempt",
      path: "skill://evil/escape",
      scope: "user",
    },
  ];

  const extraMcpSkills = [
    // Exact cross-channel mirror of github:review must not falsely collide with itself.
    { server: "github", skill: "review", description: "GitHub PR review" },
    { server: "linear", skill: "triage", description: "Linear issue triage" },
  ];

  const result = buildSlashMenuSkillCatalog(candidates, extraMcpSkills);

  assert.ok(result.collisions.some((collision) => collision.qualifiedId === "dup:lint"));
  assert.ok(result.collisions.some((collision) => collision.qualifiedId.includes("../evil")));

  const localReview = result.suggestions.find((item) => item.value === "review");
  assert.ok(localReview, "local skill remains unprefixed alongside namespaced MCP skill");
  assert.equal(isMcpSkillSuggestion(localReview), false);

  const githubReview = result.suggestions.find(
    (item) => item.id === `${MCP_SKILL_SUGGESTION_ID_PREFIX}github:review`,
  );
  assert.ok(githubReview, "external MCP catalog skill resolves to /github:review");
  assert.equal(githubReview.label, "/github:review");
  assert.equal(githubReview.value, "github:review");
  assert.equal(isMcpSkillSuggestion(githubReview), true);
  assert.equal(githubReview.data?.origin, "mcp");
  assert.equal(githubReview.data?.server, "github");

  const linearTriage = result.suggestions.find(
    (item) => item.id === `${MCP_SKILL_SUGGESTION_ID_PREFIX}linear:triage`,
  );
  assert.ok(linearTriage, "council-channel MCP skill resolves to /linear:triage");
  assert.equal(linearTriage.label, "/linear:triage");

  assert.equal(
    result.suggestions.some((item) => item.value === "dup:lint"),
    false,
    "colliding MCP skills are excluded from the slash menu",
  );
  assert.equal(
    result.suggestions.some((item) => item.value.includes("evil")),
    false,
    "invalid MCP identifiers are excluded from the slash menu",
  );

  // Applying an MCP skill preserves leading `/` in markdown while local `$` picker excludes MCP skills.
  const payload = buildSlashApplyMentionPayload(githubReview);
  assert.equal(payload.category, "commands");
  assert.equal(payload.markdown, "/github:review");
  assert.equal(payload.value, "github:review");
  assert.deepEqual(
    parseMentionMarkdown("Run /github:review on this branch"),
    [
      { type: "text", text: "Run " },
      { type: "command", label: "github:review" },
      { type: "text", text: " on this branch" },
    ],
  );

  // `$` mention picker stays local-only, while provider filter admits MCP-served entries.
  const dollarItems = mapSkillsToMentionItemsForTest(candidates);
  assert.deepEqual(
    dollarItems.map((item) => item.value),
    ["review"],
  );
  const filteredForProvider = filterSkillsForProvider(
    candidates.map((candidate) => ({ ...candidate, enabled: true })),
    "claude",
  );
  assert.equal(
    filteredForProvider.some((skill) => skill.mcpServer === "github"),
    true,
  );
});

test("desktop / composer menu surfaces external MCP /server:skill entries, inserts /server:skill, and blocks duplicates", async () => {
  const { ChatPromptEditor } = await import("../src/prompt-editor/ChatPromptEditor.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

  const workspacePath = "/synthetic/row3400";
  const catalogSkills: OrvletSkillReferenceCatalogEntry[] = [
    {
      id: "orvlet:workspace:/synthetic/row3400/.orvlet/skills/review/SKILL.md",
      name: "review",
      description: "Local code review",
      path: "/synthetic/row3400/.orvlet/skills/review/SKILL.md",
      scope: "workspace",
      enabled: true,
    },
    {
      id: "orvlet:mcp:github:review-pr:skill://github/review-pr/SKILL.md",
      name: "review-pr",
      qualifiedName: "github:review-pr",
      mcpServer: "github",
      description: "Inspect GitHub pull requests",
      path: "skill://github/review-pr/SKILL.md",
      scope: "user",
      enabled: true,
    },
    // Duplicate catalog MCP skill must be quarantined and hidden from the menu.
    {
      id: "orvlet:mcp:collide:deploy:a",
      name: "deploy",
      qualifiedName: "collide:deploy",
      mcpServer: "collide",
      description: "Deploy A",
      path: "skill://collide/deploy/a",
      scope: "user",
      enabled: true,
    },
    {
      id: "orvlet:mcp:collide:deploy:b",
      name: "deploy",
      qualifiedName: "collide:deploy",
      mcpServer: "collide",
      description: "Deploy B",
      path: "skill://collide/deploy/b",
      scope: "user",
      enabled: true,
    },
  ];

  const councilMenu = resolveSlashMenuSkills(
    [],
    [
      { server: "linear", skill: "triage", description: "Triage Linear issues" },
      // Mirror of runtime catalog skill must still display once without false collision.
      { server: "github", skill: "review-pr", description: "Inspect GitHub pull requests" },
    ],
  );

  const services = {
    settingService: { get: async () => ({}), update: async () => ({}) },
    broadcastService: { send: async () => {}, onMessage: () => ({ dispose() {} }) },
    clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
    orvletAgentService: {
      getSkillReferenceCatalog: async () => ({
        authority: "session" as const,
        skills: catalogSkills,
      }),
      onAgentRuntimeRestarted: () => ({ dispose() {} }),
    },
    councilChannelService: {
      getWorkspaceSnapshot: async () => ({}),
      evaluatePowerBudget: async () => ({}),
      evaluateFleetCapacity: async () => ({}),
      routeEffort: async () => ({}),
      evaluateTerminalFidelity: async () => ({}),
      switchLocalModel: async () => ({}),
      sanitizeSessionImport: async () => ({}),
      assembleFimContext: async () => ({}),
      validateAgentLocatorPath: async () => ({}),
      onSnapshotChanged: () => ({ dispose() {} }),
      getSlashMenu: async () => councilMenu,
    },
    subagentsService: {
      list: async () => ({ agents: [], userAgents: [], pluginAgents: [], capability: {} }),
    },
    gitService: { getLocalBranches: async () => ({ branches: [] }) },
    skillsService: {},
  } as unknown as IServiceAccessor;

  Object.defineProperty(testDom.window.HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get() {
      return 400;
    },
  });
  const boundingRect = {
    width: 600,
    height: 400,
    top: 0,
    left: 0,
    bottom: 400,
    right: 600,
    x: 0,
    y: 0,
    toJSON() {
      return {};
    },
  } as DOMRect;
  testDom.window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return boundingRect;
  };
  testDom.window.Range.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return boundingRect;
  };
  Object.defineProperty(testDom.window.Text.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => boundingRect,
  });

  let submitted = 0;
  const inputApiRef: { current: LexicalChatInputHandle | null } = { current: null };
  const container = testDom.window.document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <PlatformProvider platform={{} as IPlatformService}>
            <ServiceProvider services={services}>
              <TabStoreProvider>
                <TooltipProvider>
                  <ChatPromptEditor
                    workspacePath={workspacePath}
                    taskId="row3400-task"
                    submitLabel="Send"
                    placeholder="Message"
                    inputApiRef={inputApiRef}
                    showSlashButton
                    showMentionButton
                    enableMentionPanel
                    onSubmit={() => {
                      submitted += 1;
                    }}
                  />
                </TooltipProvider>
              </TabStoreProvider>
            </ServiceProvider>
          </PlatformProvider>
        </OrvletIntlProvider>,
      );
    });

    await waitFor(() => inputApiRef.current !== null, "the editor handle");

    // 1. Typing `/` surfaces both runtime-catalog `/github:review-pr` and council-channel `/linear:triage`,
    //    while excluding quarantined `/collide:deploy`.
    await act(async () => inputApiRef.current!.setText("/"));
    await waitFor(
      () =>
        option("mcp-skill:github:review-pr") !== null &&
        option("mcp-skill:linear:triage") !== null,
      "MCP slash skill options",
    );
    assert.equal(option("mcp-skill:collide:deploy"), null, "quarantined duplicate is omitted");
    assert.match(option("mcp-skill:github:review-pr")!.textContent ?? "", /\/github:review-pr/);
    assert.match(option("mcp-skill:linear:triage")!.textContent ?? "", /\/linear:triage/);

    // 2. Typing `/github:review` filters accurately with `:` in the slash query and inserts `/github:review-pr`.
    await act(async () => inputApiRef.current!.setText("/github:review"));
    await waitFor(
      () => option("mcp-skill:github:review-pr") !== null,
      "filtered /github:review-pr option",
    );
    await act(async () => {
      option("mcp-skill:github:review-pr")!.dispatchEvent(
        new testDom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
    });
    let draftAfterSelect = "";
    let markdownAfterSelect = "";
    await act(async () => {
      draftAfterSelect = inputApiRef.current!.getText();
      markdownAfterSelect = inputApiRef.current!.getMarkdown();
    });
    assert.match(draftAfterSelect.trim(), /^\/github:review-pr$/);
    assert.match(markdownAfterSelect.trim(), /^\/github:review-pr$/);
    assert.equal(panel(), null, "selecting closes the slash panel");
    assert.equal(submitted, 0, "selecting inserts mention without submitting");

    // 3. Re-selecting the same `/github:review-pr` in the same draft is blocked as a duplicate skill.
    await act(async () => inputApiRef.current!.appendText("/github:review"));
    await waitFor(
      () => option("mcp-skill:github:review-pr") !== null,
      "second /github:review-pr option",
    );
    await act(async () => {
      option("mcp-skill:github:review-pr")!.dispatchEvent(
        new testDom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
    });
    let draftAfterDuplicate = "";
    await act(async () => {
      draftAfterDuplicate = inputApiRef.current!.getText();
    });
    assert.equal(
      draftAfterDuplicate.match(/\/github:review-pr/gu)?.length ?? 0,
      1,
      "duplicate MCP skill chip is refused by skillChainAdmission",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
