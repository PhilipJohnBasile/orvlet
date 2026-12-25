// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/backendFrontendParityStudyCrud.test.tsx
// End-to-end UI wiring tests for backend-to-frontend parity gaps (#4, #13, #14).
import { testDom } from "./domGlobals.js";
import { pickSelectOption } from "./pickSelectOption.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, ReviewComment } from "@orvlet/shared";
import type { UserBrowserShare } from "@orvlet/shared/browser-use/user-chrome";
import type {
  ICareerService,
  IContinuingEducationService,
  ILearningService,
  ILessonService,
  IServiceAccessor,
} from "@orvlet/services";
import type { CreateTaskRequest } from "../src/app-shell/types.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { registerBaseWorkspaceServices } from "../src/store/remoteWorkspaceSessionStore.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useUserBrowserTabsMentionProvider } from "../src/mentions/providers/userBrowserTabsMentionProvider.js";
import {
  BrowserTabMentionChip,
  useBrowserTabMentions,
} from "../src/v4/composer/BrowserTabMentionChip.js";
import { useUserBrowserShareIntake } from "../src/root/useUserBrowserShareIntake.js";
import { ReviewCommentsPane } from "../src/review/ReviewCommentsPane.js";
import { FilePillDragHandle } from "../src/review/FilePillDragHandle.js";
import { FlashcardDecksDialog } from "../src/learning/FlashcardDecksDialog.js";
import { LearningPlansDialog } from "../src/learning/LearningPlansDialog.js";
import { CareerWorkspaceDialog } from "../src/career/CareerWorkspaceDialog.js";
import { LessonsDialog } from "../src/lessons/LessonsDialog.js";
import { ContinuingEducationDialog } from "../src/continuing-education/ContinuingEducationDialog.js";

const doc = testDom.window.document;
const container = () => doc.getElementById("root")!;
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

function setValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto =
    el instanceof testDom.window.HTMLTextAreaElement
      ? testDom.window.HTMLTextAreaElement.prototype
      : el instanceof testDom.window.HTMLSelectElement
        ? testDom.window.HTMLSelectElement.prototype
        : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new testDom.window.Event(el instanceof testDom.window.HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

test("#4 user browser tabs mention provider asks only when open, Include page text fetches on click, and page share opens unsent draft", async () => {
  let listCalls = 0;
  let textCalls: number[] = [];
  let shareHandler: ((share: UserBrowserShare) => void) | null = null;
  const started: Array<{ source: string; request: CreateTaskRequest }> = [];

  const platform = {
    listUserBrowserTabs: async () => {
      listCalls += 1;
      return [
        { tabId: 7, title: "Orvlet Architecture", url: "https://docs.orvlet.local/arch" },
        { tabId: 8, title: "Release Notes", url: "https://docs.orvlet.local/releases" },
      ];
    },
    getUserBrowserTabText: async (tabId: number) => {
      textCalls.push(tabId);
      return {
        title: "Orvlet Architecture",
        url: "https://docs.orvlet.local/arch",
        text: "Main owns windows, Host owns sessions.",
      };
    },
    onUserBrowserShare: (handler: (share: UserBrowserShare) => void) => {
      shareHandler = handler;
      return () => {
        shareHandler = null;
      };
    },
  } as unknown as IPlatformService;

  function Harness({ open, query }: { open: boolean; query: string }) {
    const provider = useUserBrowserTabsMentionProvider(query, open);
    const chips = useBrowserTabMentions({ workspaceKey: "/w", sessionId: "s1" });
    useUserBrowserShareIntake({
      platform,
      enabled: true,
      startNewTask: (source, request) => started.push({ source, request }),
    });
    return (
      <div>
        <div data-testid="tab-items">
          {provider.items.map((item) => (
            <button
              key={item.id}
              type="button"
              data-testid={`pick-${item.id}`}
              onClick={() => item.data?.browserTab && chips.addBrowserTabMention(item.data.browserTab)}
            >
              {item.label}
            </button>
          ))}
        </div>
        {chips.browserTabMentions.map((m) => (
          <BrowserTabMentionChip
            key={m.tabId}
            mention={m}
            loading={Boolean(chips.loadingBrowserTabIds[m.tabId])}
            error={chips.browserTabErrorById[m.tabId]}
            onIncludePageText={(id) => void chips.includeBrowserTabText(id)}
            onRemove={chips.removeBrowserTabMention}
          />
        ))}
      </div>
    );
  }

  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <Harness open={false} query="" />
        </PlatformProvider>,
      ),
    );
    await flush();
    assert.equal(listCalls, 0, "must not list browser tabs while mention panel is closed");

    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <Harness open={true} query="arch" />
        </PlatformProvider>,
      ),
    );
    await flush();
    assert.equal(listCalls, 1, "lists tabs once when panel opens");
    assert.ok(container().querySelector('[data-testid="pick-browser-tab:7"]'));
    assert.equal(container().querySelector('[data-testid="pick-browser-tab:8"]'), null);

    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="pick-browser-tab:7"]')!.click());
    await flush();
    assert.deepEqual(textCalls, [], "selecting tab attaches title+URL without reading page text");
    assert.equal(container().querySelector('[data-testid="browser-tab-mention-chip"]')?.getAttribute("data-has-page-text"), "false");

    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="browser-tab-include-text"]')!.click());
    await flush();
    assert.deepEqual(textCalls, [7], "clicking Include page text fetches that single tab");
    assert.equal(container().querySelector('[data-testid="browser-tab-mention-chip"]')?.getAttribute("data-has-page-text"), "true");

    assert.ok(shareHandler, "onUserBrowserShare listener registered");
    await act(async () =>
      shareHandler!({
        kind: "selection",
        page: { title: "Guide", url: "https://example.com/guide", text: "Key excerpt" },
      }),
    );
    assert.equal(started.length, 1);
    assert.equal(started[0]?.source, "user-browser-share");
    assert.equal(started[0]?.request.submitInitialPrompt, undefined, "browser share must stay unsent");
    assert.match(started[0]?.request.initialPrompt ?? "", /Key excerpt/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("#13 ReviewCommentsPane folds resolved diff comments into ResolvedDiffThreadBadge and FilePillDragHandle wires local drag", async () => {
  const updates: Array<{ id: string; status?: string }> = [];
  const resolvedComment: ReviewComment = {
    id: "rc-resolved",
    anchor: { kind: "diff", path: "src/app.ts", startLine: 12, endLine: 12, side: "additions", code: "+return ok;" },
    body: "Fixed null guard.",
    status: "resolved",
    createdAt: Date.UTC(2026, 10, 22, 10, 0, 0),
    updatedAt: Date.UTC(2026, 10, 22, 10, 1, 0),
  };
  const reviewCommentService = {
    list: async () => [resolvedComment],
    update: async (params: { id: string; status?: string }) => {
      updates.push({ id: params.id, status: params.status });
      return { ...resolvedComment, status: "open" as const };
    },
    remove: async () => true,
    markSent: async () => [],
    onDidChange: () => () => {},
  };
  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ reviewCommentService } as unknown as IServiceAccessor}>
          <TabStoreProvider>
            <ReviewCommentsPane
              tab={{
                id: "t1",
                type: "artifact",
                workspaceKey: "/w",
                workspacePath: "/w",
                taskId: "task-1",
                target: { kind: "review-comments", title: "Review comments" },
              }}
            />
          </TabStoreProvider>
        </ServiceProvider>,
      ),
    );
    await flush();
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="review-comments-thread-toggle"]')!.click());
    await flush();
    const badge = container().querySelector<HTMLButtonElement>('[data-testid="resolved-diff-thread-badge"]');
    assert.ok(badge, "resolved diff comment folds into ResolvedDiffThreadBadge in thread cards mode");
    await act(async () => badge!.click());
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="resolved-diff-thread-reopen"]')!.click());
    await flush();
    assert.deepEqual(updates, [{ id: "rc-resolved", status: "open" }]);
  } finally {
    await act(async () => root.unmount());
  }

  const dragged: string[] = [];
  const root2 = createRoot(container());
  try {
    await act(async () =>
      root2.render(
        <FilePillDragHandle
          filePath="/w/notes.txt"
          workspacePath="/w"
          platform={{ startFileDrag: (filePath) => dragged.push(filePath) }}
        />,
      ),
    );
    const pill = container().querySelector<HTMLElement>('[data-testid="file-pill-drag-handle"]')!;
    assert.equal(pill.getAttribute("data-native-drag-ready"), "true");
    await act(async () => {
      pill.dispatchEvent(new testDom.window.Event("dragstart", { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(dragged, ["/w/notes.txt"]);
  } finally {
    await act(async () => root2.unmount());
  }
});

test("#14 Study, Career, Lessons, and Continuing Education dialogs wire missing CRUD actions", async () => {
  const calls: string[] = [];
  const target = { workspacePath: "/work/study" };

  // 1) FlashcardDecksDialog: renameDeck
  const deckView = {
    id: "deck-1",
    title: "Algorithms",
    updatedAt: 1,
    cards: [{ id: "c1", front: "BFS", back: "Queue" }],
    sources: [],
    progress: { order: ["c1"], position: 0, known: 0, missed: 0, shuffled: false, results: {} },
    reminder: null,
  };
  // 2) LearningPlansDialog: renamePlan, deletePlan
  const planView = {
    id: "plan-1",
    title: "Fall Prep",
    issues: [],
    goals: [],
    targets: [],
    items: [],
    lastExportAt: null,
  };
  const learningService = {
    listDecks: async () => ({ decks: [{ id: "deck-1", title: deckView.title, cards: 1, known: 0, missed: 0 }], damaged: 0 }),
    getDeck: async () => deckView,
    renameDeck: async ({ title }: { title: string }) => {
      calls.push(`renameDeck:${title}`);
      return { ...deckView, title };
    },
    listPlans: async () => ({ plans: [{ id: "plan-1", title: planView.title, items: 0, issues: 0 }], damaged: 0 }),
    getPlan: async () => planView,
    renamePlan: async ({ title }: { title: string }) => {
      calls.push(`renamePlan:${title}`);
      return { ...planView, title };
    },
    deletePlan: async ({ planId }: { planId: string }) => {
      calls.push(`deletePlan:${planId}`);
      return { deleted: true as const };
    },
  } as unknown as ILearningService;

  // 3) CareerWorkspaceDialog: removeListing, deleteWorkspace
  const careerView = {
    id: "cw-1",
    title: "Staff Search",
    role: "jobseeker" as const,
    goals: [],
    sources: [],
    listings: [{ id: "lst-1", title: "Staff Eng", checkedOn: "2026-11-22", criteria: [], stale: null, corrections: [] }],
    candidates: [{ id: "self", label: "Me", sources: [] }],
    members: [],
    evidence: [],
    assessments: [],
    decisions: [],
  };
  const careerService = {
    listWorkspaces: async () => ({ workspaces: [{ id: "cw-1", title: "Staff Search", role: "jobseeker", listings: 1, candidates: 1 }], damaged: 0 }),
    connectorAvailability: async () => ({ jobsPlatforms: [], deliveryRoutes: [], note: "Local only" }),
    getWorkspace: async () => careerView,
    removeListing: async ({ listingId }: { listingId: string }) => {
      calls.push(`removeListing:${listingId}`);
      return { ...careerView, listings: [] };
    },
    deleteWorkspace: async ({ workspaceId }: { workspaceId: string }) => {
      calls.push(`deleteWorkspace:${workspaceId}`);
      return { deleted: true as const };
    },
  } as unknown as ICareerService;

  // 4) LessonsDialog: removeMaterial, removeTrack, setLearnerTrack
  const lessonTeacherView = {
    lesson: {
      id: "les-1",
      title: "Fractions",
      revision: 1,
      status: "open",
      materials: [{ id: "m1", path: "notes.md", title: "Notes" }],
      tracks: [
        { id: "t1", name: "Core", goal: "Basics", items: [] },
        { id: "t2", name: "Stretch", goal: "Advanced", items: [] },
      ],
      roster: [{ id: "r1", name: "Maya", role: "learner", trackId: "t1", status: "active" }],
      progress: [],
    },
    materialStatus: { m1: "ok" as const },
    summaries: [],
    refs: { r1: "ref-r1" },
  };
  const lessonService = {
    listLessons: async () => ({ lessons: [{ id: "les-1", title: "Fractions", revision: 1, status: "open", learners: 1 }], damaged: 0 }),
    getLesson: async () => lessonTeacherView,
    removeMaterial: async ({ materialId }: { materialId: string }) => {
      calls.push(`removeMaterial:${materialId}`);
      return { ...lessonTeacherView, lesson: { ...lessonTeacherView.lesson, materials: [] } };
    },
    removeTrack: async ({ trackId }: { trackId: string }) => {
      calls.push(`removeTrack:${trackId}`);
      return lessonTeacherView;
    },
    setLearnerTrack: async ({ entryId, trackId }: { entryId: string; trackId: string }) => {
      calls.push(`setLearnerTrack:${entryId}:${trackId}`);
      return lessonTeacherView;
    },
  } as unknown as ILessonService;

  // 5) ContinuingEducationDialog: editRecord
  let ceRecord = {
    id: "ce-1",
    question: "Dose for patient MRN 12345?",
    learningActivity: "Reviewed guideline.",
    state: "draft" as const,
    evidence: [],
    submissions: [],
    history: [],
    credit: null,
  };
  const continuingEducationService = {
    getState: async () => ({
      records: [{ record: ceRecord, creditStatus: "none" as const, textFlags: ceRecord.question.includes("MRN") ? ["MRN"] : [], providerName: null, testOnlyProvider: false }],
      providers: [],
      adapters: [],
      now: "2026-11-22T00:00:00Z",
    }),
    editRecord: async (params: { recordId: string; question?: string; learningActivity?: string }) => {
      calls.push(`editRecord:${params.recordId}:${params.question}`);
      ceRecord = { ...ceRecord, question: params.question ?? ceRecord.question, learningActivity: params.learningActivity ?? ceRecord.learningActivity };
      return { record: ceRecord, creditStatus: "none" as const, textFlags: [], providerName: null, testOnlyProvider: false };
    },
  } as unknown as IContinuingEducationService;

  const services = { learningService, careerService, lessonService, continuingEducationService } as unknown as IServiceAccessor;
  registerBaseWorkspaceServices(services);
  const root = createRoot(container());
  try {
    // 1) FlashcardDecksDialog renameDeck
    await act(async () => root.render(<FlashcardDecksDialog target={target} taskId="t1" initialDeckId="deck-1" onClose={() => {}} />));
    await flush();
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="deck-rename"]')!.click());
    await act(async () => setValue(doc.body.querySelector<HTMLInputElement>('[data-testid="deck-rename-input"]')!, "Graph Theory"));
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="deck-rename-save"]')!.click());
    await flush();
    assert.ok(calls.includes("renameDeck:Graph Theory"));

    // 2) LearningPlansDialog renamePlan & deletePlan
    await act(async () => root.render(<LearningPlansDialog target={target} onClose={() => {}} />));
    await flush();
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="plan-rename"]')!.click());
    await act(async () => setValue(doc.body.querySelector<HTMLInputElement>('[data-testid="plan-rename-input"]')!, "Spring Prep"));
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="plan-rename-save"]')!.click());
    await flush();
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="plan-delete"]')!.click());
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="plan-delete-confirm"]')!.click());
    await flush();
    assert.ok(calls.includes("renamePlan:Spring Prep"));
    assert.ok(calls.includes("deletePlan:plan-1"));

    // 3) CareerWorkspaceDialog removeListing & deleteWorkspace
    await act(async () => root.render(<CareerWorkspaceDialog target={target} onClose={() => {}} />));
    await flush();
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="career-listing-remove-lst-1"]')!.click());
    await flush();
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="career-workspace-delete"]')!.click());
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="career-workspace-delete-confirm"]')!.click());
    await flush();
    assert.ok(calls.includes("removeListing:lst-1"));
    assert.ok(calls.includes("deleteWorkspace:cw-1"));

    // 4) LessonsDialog removeMaterial, setLearnerTrack, removeTrack
    await act(async () => root.render(<LessonsDialog target={target} onClose={() => {}} />));
    await flush();
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="lesson-material-remove"]')!.click());
    await flush();
    await pickSelectOption(doc.body.querySelector('[data-testid="lesson-roster-track"]')!, "Stretch");
    await flush();
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="lesson-track-remove"]')!.click());
    await flush();
    assert.ok(calls.includes("removeMaterial:m1"));
    assert.ok(calls.includes("setLearnerTrack:r1:t2"));
    assert.ok(calls.includes("removeTrack:t1"));

    // 5) ContinuingEducationDialog editRecord
    await act(async () => root.render(<ContinuingEducationDialog onClose={() => {}} />));
    await flush();
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-record-id="ce-1"]')!.click());
    await flush();
    assert.ok(doc.body.querySelector('[data-testid="ce-text-flags"]'), "PHI flag initially visible");
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="ce-edit-record"]')!.click());
    await act(async () => setValue(doc.body.querySelector<HTMLTextAreaElement>('[data-testid="ce-edit-question"]')!, "Standard adult dosing?"));
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="ce-edit-save"]')!.click());
    await flush();
    assert.ok(calls.includes("editRecord:ce-1:Standard adult dosing?"));
    assert.equal(doc.body.querySelector('[data-testid="ce-text-flags"]'), null, "PHI flag cleared after editing");
  } finally {
    await act(async () => root.unmount());
    registerBaseWorkspaceServices(null);
  }
});
