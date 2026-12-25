// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentManagerTeamBoard.test.ts
// specs/agent-teams.md, "Team board": the Agent Manager's board panel against the real Local Host
// service on a real project folder. Cards an agent wrote (with a hand-off) are shown in their
// columns; the user adds a card, moves one and assigns one, and each change lands in the project's
// log as a `user` event; a change based on a stale revision is refused with the current board.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import { commitTeamBoardEvents, teamBoardDir, teamBoardPath } from "@orvlet/shared/team-board-node";
import { getOrvletDataRootDir, setDataBaseDir } from "../../services/src/paths.ts";
import { foldTeamBoardLog } from "@orvlet/shared/team-board";
import { createTeamBoardService } from "../../services/src/team/teamBoardService.ts";
import { teamBoardColumns, teamBoardProjects, teamBoardSummaryText } from "../src/agent-manager/teamBoardModel.js";

test("only local projects get a board, columns are ordered, the summary counts open cards", () => {
  assert.deepEqual(
    teamBoardProjects([
      { workspacePath: "/p/a", label: "A" },
      { workspacePath: "/p/a", label: "A again" },
      { workspacePath: "/p/remote", label: "R", endpointKey: "remote-1" },
      { workspacePath: "/p/none", label: "No project", isNoProject: true },
    ]),
    [{ workspacePath: "/p/a", label: "A" }],
  );
  // One board per workspace key: two tabs of the same identity are one board.
  assert.deepEqual(
    teamBoardProjects([
      { workspacePath: "/p/x", workspaceIdentity: "id-1", label: "X" },
      { workspacePath: "/p/y", workspaceIdentity: "id-1", label: "Y" },
      { workspacePath: "/p/x", workspaceIdentity: "id-2", label: "X2" },
    ]).map((project) => project.label),
    ["X", "X2"],
  );
  assert.deepEqual(teamBoardColumns(null).map((column) => column.status), ["todo", "in_progress", "blocked", "done"]);
  assert.equal(teamBoardSummaryText(null), "No cards yet");
});

test("the board panel shows agents' cards and writes the user's changes to the project's log", async () => {
  const project = await mkdtemp(join(tmpdir(), "team-board-ui-"));
  const dataBase = await mkdtemp(join(tmpdir(), "team-board-ui-data-"));
  setDataBaseDir(dataBase);
  // The board lives in Orvlet's data folder, keyed by the project, not inside the project.
  const boardDir = teamBoardDir(getOrvletDataRootDir(), { workspacePath: project });
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "customElements",
    "DocumentFragment",
    "Node",
    "Element",
    "HTMLButtonElement",
    "Event",
    "CustomEvent",
    "FocusEvent",
    "KeyboardEvent",
    "MouseEvent",
    "PointerEvent",
    "MutationObserver",
    "getComputedStyle",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  if (!("ResizeObserver" in globalThis)) {
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      writable: true,
      value: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    });
  }
  const { createRoot } = await import("react-dom/client");
  const { TeamBoardPanel } = await import("../src/agent-manager/AgentManagerTeamBoard.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const doc = dom.window.document;
  const settle = async (predicate: () => boolean, what: string) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (predicate()) return;
      await act(async () => new Promise((done) => setTimeout(done, 20)));
    }
    assert.fail(`Timed out waiting for ${what}: ${doc.body.textContent}`);
  };
  const setValue = async (element: HTMLInputElement | HTMLSelectElement, value: string, type: "input" | "change") => {
    await act(async () => {
      const proto = element.tagName === "SELECT" ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
      element.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
    });
  };
  const column = (status: string) => doc.querySelector(`[data-testid="team-board-column-${status}"]`)?.textContent ?? "";
  const log = async () => foldTeamBoardLog(await readFile(teamBoardPath(boardDir), "utf8"));
  try {
    // An agent's card, claimed by alpha and handed to beta.
    await commitTeamBoardEvents(boardDir, { name: "lead" }, [
      { type: "card.created", card: { id: "card_agent", title: "Fix the flaky test", detail: "fails 1 in 5", status: "todo" } },
    ]);
    await commitTeamBoardEvents(boardDir, { name: "alpha" }, [
      { type: "card.claimed", cardId: "card_agent", expectedRevision: 1, name: "alpha" },
      {
        type: "card.handoff",
        cardId: "card_agent",
        expectedRevision: 2,
        handoff: { to: "beta", summary: "Race in the fixture", done: [], remaining: [], files: [] },
      },
    ]);

    const service = createTeamBoardService();
    await act(async () =>
      root.render(createElement(TeamBoardPanel, { service, projects: [{ workspacePath: project, label: "Project" }] })),
    );
    await settle(() => column("in_progress").includes("Fix the flaky test"), "the agent's card");
    assert.match(column("in_progress"), /Assigned to beta/);
    assert.match(column("in_progress"), /Hand-off alpha → beta: Race in the fixture/);

    // Add a card.
    const title = doc.querySelector('input[aria-label="Title of a new team board card"]') as HTMLInputElement;
    await setValue(title, "Write the release notes", "input");
    const add = Array.from(doc.querySelectorAll("button")).find((button) => button.textContent === "Add card")!;
    await act(async () => add.click());
    await settle(() => column("todo").includes("Write the release notes"), "the user's card");
    const added = (await log()).cards.find((card) => card.title === "Write the release notes")!;
    assert.equal(added.createdBy, "user");

    // Move the agent's card to Done.
    const move = doc.querySelector('button[role="combobox"][aria-label="Column of Fix the flaky test"]') as HTMLButtonElement;
    assert.ok(move, "column combobox exists");
    await act(async () => move.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const doneOption = Array.from(doc.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (option) => option.textContent?.trim() === "Done",
    );
    assert.ok(doneOption, "Done option exists");
    await act(async () => doneOption.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
    await settle(() => column("done").includes("Fix the flaky test"), "the moved card");
    assert.equal((await log()).cards.find((card) => card.id === "card_agent")!.status, "done");

    // An agent changes the new card after the panel read it; the user's assignment is then stale.
    await commitTeamBoardEvents(boardDir, { name: "gamma" }, [
      { type: "card.claimed", cardId: added.id, expectedRevision: 1, name: "gamma" },
    ]);
    const assignee = doc.querySelector('input[aria-label="Teammate for Write the release notes"]') as HTMLInputElement;
    await setValue(assignee, "delta", "input");
    const form = assignee.closest("form")!;
    await act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    await settle(() => (doc.querySelector('[role="alert"]')?.textContent ?? "").includes("changed in the meantime"), "the stale notice");
    await settle(() => column("in_progress").includes("Assigned to gamma"), "the refreshed card");
    const stale = (await log()).cards.find((card) => card.id === added.id)!;
    assert.equal(stale.assignee, "gamma");

    // An agent adds sub-goals with a dependency and uses a channel; the goal tree and the
    // topology show them after the next read.
    await commitTeamBoardEvents(boardDir, { name: "lead", sessionId: "sess_lead" }, [
      { type: "card.created", card: { id: "card_sub1", title: "Reproduce", detail: "", status: "todo", parentId: "card_agent" } },
      { type: "card.created", card: { id: "card_sub2", title: "Patch", detail: "", status: "todo", parentId: "card_agent", dependsOn: ["card_sub1"] } },
      { type: "message.posted", message: { id: "m1", channel: "#build", body: "green" } },
      { type: "channel.subscribed", channel: "#build", subscriber: "beta" },
    ]);
    const viewButton = (label: string) =>
      Array.from(doc.querySelectorAll('[aria-label="Team board view"] button')).find((button) => button.textContent === label)!;
    const refreshButton = Array.from(doc.querySelectorAll("button")).find(
      (button) => button.getAttribute("aria-label") === "Refresh team board" || button.textContent === "Refresh",
    )!;
    await act(async () => refreshButton.click());
    await act(async () => (viewButton("Goal tree") as HTMLButtonElement).click());
    await settle(() => (doc.querySelector('[data-testid="team-goal-tree"]')?.textContent ?? "").includes("Patch"), "the goal tree");
    const tree = doc.querySelector('[data-testid="team-goal-tree"]')!;
    const nodes = Array.from(tree.querySelectorAll('[role="treeitem"]'));
    const patch = nodes.find((node) => node.querySelector("span")?.textContent === "Patch")!;
    assert.equal(patch.getAttribute("aria-level"), "2");
    assert.match(patch.textContent ?? "", /Waiting on Reproduce/);
    assert.equal(viewButton("Goal tree").getAttribute("aria-pressed"), "true");
    await act(async () => (viewButton("Topology") as HTMLButtonElement).click());
    const svg = doc.querySelector('[data-testid="team-topology"] svg')!;
    const label = svg.getAttribute("aria-label") ?? "";
    assert.match(label, /lead publishes to #build/);
    assert.match(label, /#build is read by beta/);
    assert.match(label, /alpha handed off to beta/);
    assert.ok(svg.querySelectorAll('[data-node-kind="agent"]').length >= 4, label);
    assert.equal(svg.querySelectorAll('[data-node-kind="channel"]').length, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globals[name];
    }
    setDataBaseDir(null);
    await rm(project, { recursive: true, force: true });
    await rm(dataBase, { recursive: true, force: true });
  }
});

// Row 2904: blocked and in-progress cards idle for 30 minutes are flagged with what would unblock them.
import { teamBoardStalls, teamCardStall, teamCardStallText } from "../src/agent-manager/teamBoardModel.js";
{
  const NOW = 10_000_000;
  const card = (id: string, status: string, ageMin: number, extra: Record<string, unknown> = {}) =>
    ({ id, title: `Card ${id}`, detail: "", status, createdBy: "lead", createdAt: 0, updatedAt: NOW - ageMin * 60_000, revision: 1, handoffs: [], dependsOn: [], ...extra }) as never;
  test("a card idle under 30 minutes, a todo card and a done card never stall", () => {
    const cards = [card("a", "in_progress", 29), card("b", "todo", 600), card("c", "done", 600)];
    assert.deepEqual(teamBoardStalls({ cards, channels: [] } as never, NOW), []);
  });
  test("a blocked card names the unfinished cards it waits on", () => {
    const cards = [card("dep", "in_progress", 5), card("a", "blocked", 45, { dependsOn: ["dep"] })];
    const stall = teamCardStall(cards[1], cards, NOW);
    assert.equal(stall?.minutes, 45);
    assert.match(teamCardStallText(stall!), /Stalled 45 min\. Waiting on "Card dep"/u);
  });
  test("an idle in-progress card names its assignee, and the board lists the longest idle first", () => {
    const cards = [card("a", "in_progress", 40, { assignee: "alpha" }), card("b", "blocked", 90)];
    const stalls = teamBoardStalls({ cards, channels: [] } as never, NOW);
    assert.deepEqual(stalls.map((stall) => stall.cardId), ["b", "a"]);
    assert.match(stalls[1]!.hint, /No update from alpha/u);
    assert.match(stalls[0]!.hint, /Nothing is waiting on it/u);
  });
}
