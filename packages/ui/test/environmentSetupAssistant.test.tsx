// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/environmentSetupAssistant.test.tsx
// specs/environment-setup-assistant.md (row 1934): the Environment panel offers "Prepare setup" for a
// project with no setup script; the proposal is shown, nothing runs until Check, and Save is available
// only for the checked, unedited script. Only the Host's environment service is a fake.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { EnvironmentSetupProposal, EnvironmentSetupVerification, ProjectEnvironmentState } from "@orvlet/shared";
import { EnvironmentSetupAssistant } from "../src/environments/EnvironmentSetupAssistant.js";
import type { ProjectEnvironmentController } from "../src/environments/useProjectEnvironment.js";

const flush = async (times = 6) => {
  for (let index = 0; index < times; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 15)));
};

function setValue(element: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

const proposal: EnvironmentSetupProposal = {
  workspaceKey: "/work/app",
  gitRepository: true,
  hasEnvironmentFile: false,
  hasSetupScript: false,
  detections: [{ manager: "pnpm", evidence: ["package.json", "pnpm-lock.yaml"], install: "pnpm install --frozen-lockfile", test: "pnpm test" }],
  script: "set -e\npnpm install --frozen-lockfile",
  testCommand: "pnpm test",
  notes: [],
};

function makeController(service: object, state: Partial<ProjectEnvironmentState> = {}, refreshes: string[] = []): ProjectEnvironmentController {
  return {
    available: true,
    service: service as never,
    ref: { workspacePath: "/work/app" },
    workspaceKey: "/work/app",
    state: { workspaceKey: "/work/app", workspacePath: "/work/app", file: { status: "missing", filePath: "/work/app/.orvlet/environment.toml" }, trust: "untrusted", autoVerify: false, missingSecrets: [], folderTrusted: true, ...state } as ProjectEnvironmentState,
    runs: [],
    candidates: [],
    loading: false,
    error: null,
    refresh: async () => void refreshes.push("refresh"),
    refreshCandidates: async () => undefined,
    perform: async () => null,
    failure: null,
    clearFailure: () => undefined,
  };
}

test("Prepare setup shows the proposal, runs nothing until Check, and saves only the checked script after Save", async () => {
  const calls: string[] = [];
  let verification: EnvironmentSetupVerification | null = null;
  const service = {
    proposeSetup: async () => {
      calls.push("proposeSetup");
      return proposal;
    },
    startSetupVerification: async (params: { script: string; testCommand: string | null }) => {
      calls.push(`start:${params.script.replace(/\n/gu, "|")}:${params.testCommand}`);
      verification = {
        verificationId: "v1",
        workspaceKey: "/work/app",
        status: "running",
        scriptSha256: "a".repeat(64),
        testCommand: params.testCommand,
        steps: [
          { name: "Install", command: params.script, status: "running", exitCode: null, outputTail: "" },
          { name: "Test", command: params.testCommand!, status: "pending", exitCode: null, outputTail: "" },
        ],
        worktreeRemoved: false,
        startedAt: 1,
      };
      return verification;
    },
    getSetupVerification: async () => {
      calls.push("poll");
      verification = {
        ...verification!,
        status: "passed",
        commit: "0123456789abcdef0123",
        worktreeRemoved: true,
        steps: [
          { name: "Install", command: "x", status: "succeeded", exitCode: 0, outputTail: "Lockfile is up to date" },
          { name: "Test", command: "pnpm test", status: "succeeded", exitCode: 0, outputTail: "12 tests passed" },
        ],
      };
      return verification;
    },
    saveVerifiedSetup: async (params: { verificationId: string; approved: boolean }) => {
      calls.push(`save:${params.verificationId}:${params.approved}`);
      return { filePath: "/work/app/.orvlet/environment.toml", contentHash: "h", scriptSha256: "s", addedTestAction: true };
    },
  };
  const refreshes: string[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const document = testDom.window.document;
  const byId = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
  try {
    await act(async () => root.render(<EnvironmentSetupAssistant pollMs={5} controller={makeController(service, {}, refreshes)} />));
    assert.deepEqual(calls, [], "mounting the panel inspects and runs nothing");
    await act(async () => byId("environment-setup-open")!.click());
    await flush();
    assert.deepEqual(calls, ["proposeSetup"]);
    assert.match(byId("environment-setup-detections")!.textContent ?? "", /pnpm: found package\.json, pnpm-lock\.yaml/u);
    assert.equal(byId<HTMLTextAreaElement>("environment-setup-script")!.value, "set -e\npnpm install --frozen-lockfile");
    assert.equal(byId<HTMLTextAreaElement>("environment-setup-test")!.value, "pnpm test");
    assert.equal(byId<HTMLButtonElement>("environment-setup-save")!.disabled, true, "nothing can be saved before a passing check");

    await act(async () => byId("environment-setup-check")!.click());
    await flush();
    assert.equal(calls[1], "start:set -e|pnpm install --frozen-lockfile:pnpm test");
    assert.ok(calls.includes("poll"));
    assert.match(byId("environment-setup-result")!.textContent ?? "", /Install: Passed \(exit 0\)[\s\S]*Test: Passed[\s\S]*12 tests passed/u);
    assert.match(byId("environment-setup-passed")!.textContent ?? "", /Passed in a fresh worktree at 0123456789ab, which has been removed/u);
    assert.equal(byId<HTMLButtonElement>("environment-setup-save")!.disabled, false);

    // Editing the script invalidates the check.
    await act(async () => setValue(byId<HTMLTextAreaElement>("environment-setup-script")!, "set -e\nrm -rf /"));
    assert.equal(byId<HTMLButtonElement>("environment-setup-save")!.disabled, true, "an edited script was not checked");
    assert.match(byId("environment-setup-result")!.textContent ?? "", /changed since the check/u);
    await act(async () => setValue(byId<HTMLTextAreaElement>("environment-setup-script")!, "set -e\npnpm install --frozen-lockfile"));
    assert.equal(byId<HTMLButtonElement>("environment-setup-save")!.disabled, false);

    assert.equal(calls.some((call) => call.startsWith("save")), false, "nothing was saved yet");
    await act(async () => byId("environment-setup-save")!.click());
    await flush();
    assert.ok(calls.includes("save:v1:true"));
    assert.deepEqual(refreshes, ["refresh"], "the panel reloads the environment state after saving");
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});

test("the assistant is hidden when a setup script exists or the file is invalid, and check is blocked in an untrusted folder", async () => {
  const service = { proposeSetup: async () => proposal };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    const withSetup = { file: { status: "ok", filePath: "f", contentHash: "h", definition: { setup: { script: "make" }, actions: [], servers: [], env: {}, secrets: {} } } } as unknown as Partial<ProjectEnvironmentState>;
    await act(async () => root.render(<EnvironmentSetupAssistant controller={makeController(service, withSetup)} />));
    assert.equal(container.querySelector('[data-testid="environment-setup-assistant"]'), null);
    await act(async () => root.render(<EnvironmentSetupAssistant controller={makeController(service, { file: { status: "invalid", filePath: "f", contentHash: "", issues: ["bad"] } })} />));
    assert.equal(container.querySelector('[data-testid="environment-setup-assistant"]'), null);
    await act(async () => root.render(<EnvironmentSetupAssistant controller={makeController(service, { folderTrusted: false })} />));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="environment-setup-open"]')!.click());
    await flush();
    assert.match(testDom.window.document.body.textContent ?? "", /Trust this folder before running its environment scripts/u);
    assert.equal(testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="environment-setup-check"]')!.disabled, true);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
