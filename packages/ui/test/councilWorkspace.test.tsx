import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { ComparisonTurnView, CouncilSessionConfig, ModelComparisonView } from "@orvlet/shared/model-comparisons";
import { CouncilSessionView } from "../src/council/CouncilSessionView.js";
import { CouncilSetupView } from "../src/council/CouncilSetupView.js";
import { createQuickPickCommands } from "../src/quickpick/quickPickCommands.js";
import enUS from "../src/i18n/locales/en-US.js";

const models = [
  { id: "local/a", label: "Local Alpha" },
  { id: "cloud/b", label: "Cloud Beta" },
  { id: "cloud/c", label: "Cloud Chair" },
];
const config: CouncilSessionConfig = {
  preset: "custom",
  seats: [{ model: models[0]!.id, role: "Architecture" }, { model: models[1]!.id, nonVoting: true }],
  rubric: [{ id: "risk", label: "Risk" }, { id: "clarity", label: "Clarity" }],
  targetBar: 9.5,
  chairModel: models[2]!.id,
};

async function withDom(run: (window: JSDOM["window"]) => Promise<void>) {
  const proto = testDom.window.HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture = () => false;
  proto.releasePointerCapture = () => {};
  proto.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  container.innerHTML = "";
  await run(testDom.window);
}

test("Quick start configures a real model, lens, dissenter, chair and target with a chat seed", async () => {
  await withDom(async (window) => {
    const { createRoot } = await import("react-dom/client");
    const container = window.document.getElementById("root")!;
    const root = createRoot(container);
    const submitted: { config: CouncilSessionConfig; prompt: string }[] = [];
    try {
      await act(async () => root.render(createElement(CouncilSetupView, {
        draft: { prompt: "Review the supplied plan." }, choices: models, busy: false,
        onStart: (value, prompt) => submitted.push({ config: value, prompt }),
      })));
      const click = async (name: string) => {
        const control = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes(name));
        assert.ok(control, name);
        await act(async () => control.click());
      };
      const change = async (selector: string, value: string, index = 0) => {
        const element = container.querySelectorAll<HTMLInputElement | HTMLSelectElement>(selector)[index];
        assert.ok(element, selector);
        const select = element.tagName === "SELECT";
        const prototype = select ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
        await act(async () => {
          Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
          element.dispatchEvent(new window.Event(select ? "change" : "input", { bubbles: true }));
        });
      };
      const chooseOption = async (testId: string, label: string) => {
        const trigger = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
        assert.ok(trigger, testId);
        await act(async () => {
          trigger.focus();
          trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
        const option = [...window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes(label));
        assert.ok(option, `option ${label} for ${testId}`);
        await act(async () => {
          option.click();
        });
      };
      await click("Adversarial red-team");
      assert.match(container.querySelector('[data-testid="council-seat-vote-1"]')?.textContent ?? "", /Dissenter/u);
      await chooseOption("council-seat-model-0", models[0]!.label);
      await chooseOption("council-seat-model-1", models[1]!.label);
      await chooseOption("council-chair-model", models[2]!.label);
      await change("input[placeholder=Optional]", "Systems architecture");
      const target = container.querySelector<HTMLInputElement>("input[type=checkbox]")!;
      await act(async () => target.click());
      await change('input[aria-label="Target score"]', "9.5");
      await click("Convene council");

      assert.equal(submitted.length, 1);
      const [{ config: saved, prompt }] = submitted as [typeof submitted[number]];
      assert.equal(prompt, "Review the supplied plan.");
      assert.equal(saved.preset, "red-team");
      assert.equal(saved.seats[0]?.role, "Systems architecture");
      assert.equal(saved.seats[1]?.nonVoting, true);
      assert.equal(saved.chairModel, models[2]!.id);
      assert.equal(saved.targetBar, 9.5);
      assert.ok(saved.rubric.some(({ label }) => label === "Assumptions"));
    } finally {
      await act(async () => root.unmount());
    }
  });
});

function completedRound(id: string, votingRisk: number, barPassed: boolean): ComparisonTurnView {
  return {
    id, prompt: "Candidate", createdAt: 1, canVote: false, councilConfig: config,
    answers: config.seats.map(({ model }) => ({ model, status: "done", text: "Blind assessment" })),
    council: {
      status: "done", chairModel: config.chairModel, createdAt: 2,
      consensus: "Proceed after revision.", disagreements: ["Budget remains unknown."],
      dissenterHighlights: ["Evidence is incomplete."], recommendation: "Measure capacity.",
      barPassed,
      scores: config.seats.map(({ model }) => ({ model, score: 10, rationale: "Overall." })),
      rubricScores: config.seats.flatMap(({ model, nonVoting }) => config.rubric.map(({ id: criterionId }) => ({
        model, criterionId, score: nonVoting ? 2 : criterionId === "risk" ? votingRisk : 10, rationale: "Individual rationale.",
      }))),
    },
  };
}

function renderSession(turns: ComparisonTurnView[]) {
  const session: ModelComparisonView = {
    id: "council-123", title: "Architecture panel", mode: "side-by-side", models: config.seats.map(({ model }) => model),
    reasoningLevels: null, createdAt: 1, updatedAt: 2, running: false, councilConfig: config, turns,
  };
  return renderToStaticMarkup(createElement(CouncilSessionView, {
    session, busy: false, canRun: true,
    modelLabel: (model) => models.find(({ id }) => id === model)?.label ?? model,
    onStop() {}, onNext: async () => true, onChair() {}, onCopy() {}, onSendToChat() {},
  }));
}

test("the scorecard renders exact rubric cells, voting outcomes and both rounds in the trajectory", () => {
  const first = completedRound("round-1", 8.75, false);
  const second = completedRound("round-2", 9.5, true);
  const unmet = new JSDOM(renderSession([first]));
  const cleared = new JSDOM(renderSession([first, second]));
  try {
    const low = unmet.window.document;
    const high = cleared.window.document;
    assert.match(low.querySelector('[data-testid="council-bar-result"]')?.textContent ?? "", /9.5 · Unmet/);
    assert.match(high.querySelector('[data-testid="council-bar-result"]')?.textContent ?? "", /9.5 · Cleared/);
    const scorecard = high.querySelector('[aria-label="Rubric scorecard"]')!;
    assert.match(scorecard.textContent ?? "", /OverallRiskClarity/);
    assert.match(scorecard.textContent ?? "", /Local AlphaArchitecture10.09.5Pass10.0Pass/);
    assert.match(scorecard.textContent ?? "", /Cloud BetaNon-voting dissenter10.02.02.0/);
    const trajectory = high.querySelector('[aria-label="Round-by-round trajectory"]')!;
    assert.match(trajectory.textContent ?? "", /Round 18.752.0Dissenter8.759.5Unmet/);
    assert.match(trajectory.textContent ?? "", /Round 29.52.0Dissenter9.59.5Cleared/);
    assert.match(high.body.textContent ?? "", /Chair recommendationMeasure capacity/);
    assert.match(high.body.textContent ?? "", /Dissenter highlightsEvidence is incomplete/);
  } finally {
    unmet.window.close();
    cleared.window.close();
  }
});

test("Council is connected to Command Center, the desktop sidebar and Ask other AIs", async () => {
  const ran: string[] = [];
  const commands = createQuickPickCommands({
    allowOpenWorkspace: true, isSidebarVisible: true, themeTarget: "dark", shortcuts: {},
    handlers: { openCouncil: () => ran.push("open"), newCouncil: () => ran.push("new") },
  } as never);
  for (const [id, title] of [["open-council", "Open Council"], ["new-council", "New council session…"]]) {
    const command = commands.find((item) => item.id === id);
    assert.ok(command);
    assert.equal((enUS as Record<string, string>)[command.titleId], title);
    command.run();
  }
  assert.deepEqual(ran, ["open", "new"]);
  const [sidebar, shell, bridge, pane] = await Promise.all([
    "../src/WorkspaceSidebar.tsx", "../src/app-shell/WorkspaceShellLayout.tsx",
    "../src/conversation-bridge/ConversationBridgeDialog.tsx", "../src/v4/SessionPane.tsx",
  ].map((path) => readFile(new URL(path, import.meta.url), "utf8")));
  assert.match(sidebar ?? "", /sidebar-group-agents-chat[\s\S]*onClick=\{onOpenCouncil\}[\s\S]*sidebar-destination-council/);
  assert.match(shell ?? "", /onNewCouncilRequested\(\(draft\)[\s\S]*handleOpenCouncil\(\)/);
  assert.match(shell ?? "", /workspaceMainView === "council"[\s\S]*<CouncilWorkspaceView/);
  assert.match(pane ?? "", /onOpenCouncil=\{isDesktop \? requestNewCouncil/);
  assert.match(bridge ?? "", /onOpenCouncil\(\{ preset, prompt, origin: \{ sessionId, workspaceKey \}/);
});

test("Next blind round submits only the candidate and leaves the checklist in the workspace", async () => {
  await withDom(async (window) => {
    const { createRoot } = await import("react-dom/client");
    const container = window.document.getElementById("root")!;
    const root = createRoot(container);
    const sent: string[] = [];
    const session: ModelComparisonView = {
      id: "council-123", title: "Architecture panel", mode: "side-by-side", models: config.seats.map(({ model }) => model),
      reasoningLevels: null, createdAt: 1, updatedAt: 2, running: false, councilConfig: config,
      turns: [completedRound("round-1", 8.75, false)],
    };
    try {
      await act(async () => root.render(createElement(CouncilSessionView, {
        session, busy: false, canRun: true, modelLabel: (model) => model,
        onStop() {}, onNext: async (prompt) => { sent.push(prompt); return true; }, onChair() {}, onCopy() {}, onSendToChat() {},
      })));
      const next = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Next blind round"));
      assert.ok(next);
      await act(async () => next.click());
      const form = container.querySelector("form")!;
      assert.equal(form.querySelector("textarea")?.value, "Candidate");
      assert.match(form.textContent ?? "", /Show revision checklist/);
      assert.match(form.textContent ?? "", /Measure capacity/);
      await act(async () => form.requestSubmit());
      assert.deepEqual(sent, ["Candidate"]);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("the verdict handoff waits for the exact originating composer and is accepted once", async () => {
  await withDom(async () => {
    const { stageComposerAppendForNavigation, deliverComposerAppendAfterNavigation, onComposerQuote } =
      await import("../src/v4/composer/composerQuoteInsert.js");
    const additions: string[] = [];
    stageComposerAppendForNavigation({ workspaceKey: "project-a", targetSessionId: "original", markdown: "Council verdict" });
    const dispose = onComposerQuote((request) => {
      request.accepted = true;
      additions.push(request.markdown);
    });
    try {
      deliverComposerAppendAfterNavigation("original", "project-b");
      deliverComposerAppendAfterNavigation("other", "project-a");
      assert.deepEqual(additions, []);
      deliverComposerAppendAfterNavigation("original", "project-a");
      deliverComposerAppendAfterNavigation("original", "project-a");
      assert.deepEqual(additions, ["Council verdict"]);
    } finally {
      dispose();
    }
  });
});

test("Council 2.0 renders Kish effective votes, Minority Sentinel advisory indicator, RTV bracket provenance, and PDR refinement handoff", async () => {
  const council2Turn: ComparisonTurnView = {
    ...completedRound("round-v2", 9.5, true),
    council: {
      ...completedRound("round-v2", 9.5, true).council!,
      chairStrategy: "rtv-bracket",
      telemetry: {
        seatCount: 4,
        meanPairwiseCorrelation: 0.22,
        effectiveVotes: 2.4,
        familyDiversityCount: 3,
        chairStrategy: "rtv-bracket",
        suggestedRtvBracket: true,
      },
      bracketRounds: [
        {
          roundIndex: 1,
          matches: [
            {
              matchId: "r1-m1",
              entrantSeatIds: ["seat-0", "seat-1"],
              winnerSeatId: "seat-0",
              rationale: "Backed by concrete benchmark numbers.",
              carriedForwardRisks: ["Verify cold-start memory overhead."],
            },
          ],
          advancingSeatIds: ["seat-0"],
        },
      ],
      minoritySentinel: {
        status: "inspect-minority",
        overrideConfidence: 0.76,
        rationaleFactors: [
          "Majority seats show high homogeneity (0.84), reducing independent confirmation.",
          "Minority response carries 2.60x higher concrete evidence specificity than the majority.",
        ],
        advisoryOnly: true,
        minoritySeatIds: ["seat-1"],
      },
    },
  };

  const markup = renderSession([council2Turn]);
  const dom = new JSDOM(markup);
  try {
    const doc = dom.window.document;
    assert.match(
      doc.querySelector('[data-testid="council-effective-votes"]')?.textContent ?? "",
      /Effective votes:\s*2\.4\s*\/\s*4\s*·\s*3\s*families/u,
    );
    const sentinel = doc.querySelector('[data-testid="council-minority-sentinel"]');
    assert.ok(sentinel, "Minority sentinel advisory should render");
    assert.equal(sentinel.getAttribute("data-sentinel-status"), "inspect-minority");
    assert.match(sentinel.textContent ?? "", /Advisory · Inspect minority/u);
    assert.match(sentinel.textContent ?? "", /Signal 76%/u);
    assert.match(sentinel.textContent ?? "", /Advisory only — does not override the Chair verdict/u);
    assert.match(sentinel.textContent ?? "", /high homogeneity/u);

    const bracket = doc.querySelector('[data-testid="council-rtv-bracket"]');
    assert.ok(bracket, "RTV bracket provenance should render");
    assert.match(bracket.textContent ?? "", /RTV tournament bracket \(1 round\)/u);
    assert.match(bracket.textContent ?? "", /Backed by concrete benchmark numbers/u);
    assert.match(bracket.textContent ?? "", /Verify cold-start memory overhead/u);
  } finally {
    dom.window.close();
  }

  // Interactive test: clicking "Refine from distilled findings (PDR)" seeds the composer with the distilled prompt.
  await withDom(async (window) => {
    const { createRoot } = await import("react-dom/client");
    const container = window.document.getElementById("root")!;
    const root = createRoot(container);
    const submitted: string[] = [];
    const session: ModelComparisonView = {
      id: "council-v2-ui",
      title: "Council 2.0 session",
      mode: "side-by-side",
      models: config.seats.map(({ model }) => model),
      reasoningLevels: null,
      createdAt: 1,
      updatedAt: 2,
      running: false,
      councilConfig: { ...config, chairStrategy: "rtv-bracket" },
      turns: [council2Turn],
    };
    try {
      await act(async () =>
        root.render(
          createElement(CouncilSessionView, {
            session,
            busy: false,
            canRun: true,
            modelLabel: (model) => models.find(({ id }) => id === model)?.label ?? model,
            onStop() {},
            onNext: async (prompt) => {
              submitted.push(prompt);
              return true;
            },
            onChair() {},
            onCopy() {},
            onSendToChat() {},
          }),
        ),
      );
      const pdrButton = container.querySelector<HTMLButtonElement>('[data-testid="council-pdr-refine"]');
      assert.ok(pdrButton, "Refine from distilled findings (PDR) button must render");
      assert.match(pdrButton.textContent ?? "", /Refine from distilled findings \(PDR\)/u);
      await act(async () => pdrButton.click());
      const form = container.querySelector("form")!;
      const textareaValue = form.querySelector("textarea")?.value ?? "";
      assert.match(textareaValue, /Winning hypothesis to build on:/u);
      assert.match(textareaValue, /Measure capacity\./u);
      assert.match(textareaValue, /Verified agreements to preserve:/u);
      assert.match(textareaValue, /Advisory minority check:/u);
      await act(async () => form.requestSubmit());
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0], textareaValue);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("Council setup view allows choosing RTV tournament bracket chair strategy", async () => {
  await withDom(async (window) => {
    const { createRoot } = await import("react-dom/client");
    const container = window.document.getElementById("root")!;
    const root = createRoot(container);
    const submitted: { config: CouncilSessionConfig; prompt: string }[] = [];
    try {
      await act(async () =>
        root.render(
          createElement(CouncilSetupView, {
            draft: { prompt: "Compare queue architectures." },
            choices: models,
            busy: false,
            onStart: (value, prompt) => submitted.push({ config: value, prompt }),
          }),
        ),
      );
      const chooseOption = async (testId: string, label: string) => {
        const trigger = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
        assert.ok(trigger, testId);
        await act(async () => {
          trigger.focus();
          trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
        const option = [...window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
          el.textContent?.includes(label),
        );
        assert.ok(option, `option ${label} for ${testId}`);
        await act(async () => option.click());
      };
      await chooseOption("council-seat-model-0", models[0]!.label);
      await chooseOption("council-seat-model-1", models[1]!.label);
      await chooseOption("council-chair-strategy", "RTV tournament bracket");
      const convene = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Convene council"),
      );
      assert.ok(convene);
      await act(async () => convene.click());
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0]?.config.chairStrategy, "rtv-bracket");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
