// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2033 (specs/worktrees.md, "Settled shelf"): the sidebar layout with the shelf and the settle store.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { SettleDecision } from "@orvlet/shared/workspace-settle";
import { buildSettledShelfLayout } from "../src/WorkspaceSidebar/settledShelfLayout.js";

// The store reads the browser's local storage; the test window provides it as the global.
const storageHolder = globalThis as unknown as { localStorage?: Storage };
if (!storageHolder.localStorage) Object.defineProperty(globalThis, "localStorage", { configurable: true, value: testDom.window.localStorage });
const loadStore = () => import("../src/store/workspaceSettleStore.js");

const tab = (id: string, path: string) => ({ id, workspacePath: path, label: id });
const parentOf = (id: string, path: string) => ({ tab: tab(id, path), worktree: null });
const childOf = (id: string, path: string, parentPath: string, nested = true) => ({
  tab: tab(id, path),
  worktree: {
    info: { worktreePath: path, branch: `orvlet/${id}`, parentWorkspacePath: parentPath, parentProjectIdentity: parentPath },
    label: `p · ${id}`,
    nested,
  },
});
const settledReason = (reason: SettleDecision["reason"]): SettleDecision => ({ settled: true, reason });
const live: SettleDecision = { settled: false, reason: null };

test("row 2033: settled worktree rows leave the live list and sit behind a collapsible header after the project's last live row", () => {
  const entries = [parentOf("p", "/p"), childOf("w1", "/w/1", "/p"), childOf("w2", "/w/2", "/p"), childOf("w3", "/w/3", "/p"), parentOf("q", "/q"), childOf("x1", "/w/x1", "/q")];
  const decisions = new Map<string, SettleDecision>([["/w/1", settledReason("idle")], ["/w/2", live], ["/w/3", settledReason("merged")], ["/w/x1", live]]);

  const collapsed = buildSettledShelfLayout(entries, decisions, new Set());
  assert.deepEqual(
    collapsed.items.map((item) => (item.kind === "row" ? item.entry.tab.id : `shelf(${item.count},${item.expanded})`)),
    ["p", "w2", "shelf(2,false)", "q", "x1"],
  );
  assert.deepEqual(collapsed.sortableIds, ["p", "w2", "q", "x1"], "a collapsed shelf draws no rows");

  const expanded = buildSettledShelfLayout(entries, decisions, new Set(["p"]));
  assert.deepEqual(
    expanded.items.map((item) => (item.kind === "row" ? item.entry.tab.id : `shelf(${item.count},${item.expanded})`)),
    ["p", "w2", "shelf(2,true)", "w1", "w3", "q", "x1"],
    "expanded: the settled rows follow the header in their own order",
  );
  assert.deepEqual(expanded.sortableIds, ["p", "w2", "w1", "w3", "q", "x1"]);
  const header = expanded.items.find((item) => item.kind === "shelf");
  assert.equal(header?.kind === "shelf" ? header.parentLabel : "", "p");
});

test("row 2033: a project with nothing settled has no shelf; the parent and a non-nested worktree are never shelved", () => {
  const entries = [parentOf("p", "/p"), childOf("w1", "/w/1", "/p"), childOf("orphan", "/w/o", "/gone", false)];
  const noneSettled = buildSettledShelfLayout(entries, new Map([["/w/1", live]]), new Set());
  assert.equal(noneSettled.items.some((item) => item.kind === "shelf"), false);
  const allSettled = buildSettledShelfLayout(entries, new Map<string, SettleDecision>([["/p", settledReason("manual")], ["/w/o", settledReason("idle")], ["/w/1", live]]), new Set());
  assert.deepEqual(allSettled.items.map((item) => (item.kind === "row" ? item.entry.tab.id : "shelf")), ["p", "w1", "orphan"]);
});

test("row 2033: the store keeps facts, coalesces activity, clears choices on activity and persists across a reload", async () => {
  const { readWorkspaceSettleState, useWorkspaceSettleStore } = await loadStore();
  const store = useWorkspaceSettleStore;
  store.setState({ records: {}, noticeShown: false });
  const key = "/w/store";
  store.getState().recordActivity(key, 1_000_000);
  store.getState().recordActivity(key, 1_010_000);
  assert.equal(store.getState().records[key]?.lastActiveAt, 1_000_000, "within a minute: not rewritten");
  store.getState().settle(key, 1_020_000);
  assert.equal(store.getState().records[key]?.override, "settled");
  store.getState().keepActive(key, 1_030_000);
  assert.equal(store.getState().records[key]?.override, "active");
  store.getState().recordActivity(key, 1_200_000);
  assert.equal(store.getState().records[key]?.override, undefined, "activity clears Keep active");
  store.getState().setReview(key, { state: "merged", changedAt: 5 });
  store.getState().observeHead(key, "aaa");
  store.getState().markNoticeShown();

  const reread = readWorkspaceSettleState(localStorage);
  assert.equal(reread.noticeShown, true);
  assert.deepEqual(reread.records[key], { lastActiveAt: 1_200_000, review: { state: "merged", changedAt: 5 }, headSha: "aaa" });
  store.getState().forget(key);
  assert.equal(readWorkspaceSettleState(localStorage).records[key], undefined);
});

test("row 2033: malformed stored facts are dropped and broken storage reads as empty", async () => {
  const { WORKSPACE_SETTLE_STORAGE_KEY, readWorkspaceSettleState } = await loadStore();
  localStorage.setItem(
    WORKSPACE_SETTLE_STORAGE_KEY,
    JSON.stringify({ records: { good: { lastActiveAt: 5 }, badNumber: { lastActiveAt: "x" }, badOverride: { override: "parked" }, badReview: { review: { state: "weird" } }, "": { lastActiveAt: 1 } }, noticeShown: "yes" }),
  );
  const state = readWorkspaceSettleState(localStorage);
  assert.deepEqual(Object.keys(state.records), ["good"]);
  assert.equal(state.noticeShown, false);
  localStorage.setItem(WORKSPACE_SETTLE_STORAGE_KEY, "{not json");
  assert.deepEqual(readWorkspaceSettleState(localStorage), { records: {}, noticeShown: false });
  assert.deepEqual(readWorkspaceSettleState(null), { records: {}, noticeShown: false });
  localStorage.removeItem(WORKSPACE_SETTLE_STORAGE_KEY);
});
