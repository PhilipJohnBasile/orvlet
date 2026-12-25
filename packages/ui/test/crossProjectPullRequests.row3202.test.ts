// Run with: cd packages/ui && ../../node_modules/.bin/tsx --test test/crossProjectPullRequests.row3202.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { collectCrossProjectPullRequests, type CrossProjectProjectRef } from "../src/settings/crossProjectPullRequests.ts";

const alpha: CrossProjectProjectRef = { key: "/work/alpha", label: "Alpha", workspacePath: "/work/alpha" };
const beta: CrossProjectProjectRef = { key: "remote:ssh:box:/work/beta", label: "Beta", workspacePath: "/work/beta", workspaceIdentity: "remote:ssh:box:/work/beta" };

test("row 3202: pull requests from every project are listed together, grouped by project and newest first", () => {
  const result = collectCrossProjectPullRequests([alpha, beta], [
    { project: beta, ok: true, requests: [{ number: 7, title: "Beta fix", state: "open", updatedAt: "2026-11-08T10:00:00Z" }] },
    {
      project: alpha,
      ok: true,
      requests: [
        { number: 3, title: "Alpha older", state: "merged", updatedAt: "2026-11-01T10:00:00Z" },
        { number: 4, title: "Alpha newer", state: "open", updatedAt: "2026-11-09T10:00:00Z", author: "sam" },
      ],
    },
  ]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.rows.map((row) => `${row.projectLabel}#${row.request.number}`), ["Alpha#4", "Alpha#3", "Beta#7"]);
  assert.equal(result.rows[0]?.workspacePath, "/work/alpha");
  assert.equal(result.rows[2]?.workspaceIdentity, "remote:ssh:box:/work/beta");
});

test("row 3202: the same pull-request number in two projects stays two rows", () => {
  const result = collectCrossProjectPullRequests([alpha, beta], [
    { project: alpha, ok: true, requests: [{ number: 7, title: "Alpha seven", state: "open", repository: "org/alpha" }] },
    { project: beta, ok: true, requests: [{ number: 7, title: "Beta seven", state: "open", repository: "org/beta" }] },
  ]);
  assert.equal(result.rows.length, 2);
  assert.equal(new Set(result.rows.map((row) => row.key)).size, 2);
  assert.deepEqual(result.rows.map((row) => row.request.title), ["Alpha seven", "Beta seven"]);
});

test("row 3202: a project that cannot list pull requests is named, not dropped silently", () => {
  const result = collectCrossProjectPullRequests([alpha, beta], [
    { project: alpha, ok: false, message: "Sign in to GitHub first." },
    { project: beta, ok: true, requests: [] },
  ]);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.errors, [{ projectKey: "/work/alpha", projectLabel: "Alpha", message: "Sign in to GitHub first." }]);
});
