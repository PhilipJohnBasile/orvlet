import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createQuickPickCommands } from "../src/quickpick/quickPickCommands.js";
import { addProjectAuthoringListener, requestProjectAuthoring, type ProjectAuthoringRequest } from "../src/project-authoring/projectAuthoringRequests.js";

test("Catch me up dispatches the captured remote session and identity through the authoring host listener", () => {
  const dom = new JSDOM("<html></html>");
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, "CustomEvent", { configurable: true, value: dom.window.CustomEvent });
  const received: ProjectAuthoringRequest[] = [];
  const remove = addProjectAuthoringListener((request) => received.push(request));
  const request: ProjectAuthoringRequest = { kind: "project-briefing", target: { workspacePath: "/same", workspaceIdentity: "remote:alpha:/same" }, remoteSessionId: "connection-alpha" };
  const noop = () => {};
  const options = {
    allowOpenWorkspace: true, isSidebarVisible: true, themeTarget: "dark" as const,
    shortcuts: { newTask: "", openWorkspace: "", toggleSidebar: "", toggleTerminal: "" },
    handlers: { createTask: noop, openWorkspace: noop, openSettings: noop, openSkillsSettings: noop, openMcpSettings: noop, switchTheme: noop, openFeedback: noop, exportLogs: noop, openProductDocs: noop, toggleSidebar: noop, toggleTerminal: noop, togglePreview: noop, openTerminalTab: noop, openBrowserTab: noop, openReviewTab: noop, openProjectBriefing: () => { requestProjectAuthoring(request); } },
  };
  try {
    const command = createQuickPickCommands(options).find((item) => item.id === "project-briefing");
    assert.ok(command);
    command.run();
    assert.deepEqual(received, [request]);
    assert.equal(createQuickPickCommands({ ...options, handlers: { ...options.handlers, openProjectBriefing: null } }).some((item) => item.id === "project-briefing"), false);
  } finally {
    remove(); dom.window.close();
    Reflect.deleteProperty(globalThis, "window"); Reflect.deleteProperty(globalThis, "CustomEvent");
  }
});

test("briefing dialog state keys isolate equal paths by identity and owning session", async () => {
  const { projectBriefingDialogKey } = await import("../src/project-authoring/projectAuthoringRequests.js");
  const alpha = { workspacePath: "/same", workspaceIdentity: "remote:alpha:/same" };
  const beta = { workspacePath: "/same", workspaceIdentity: "remote:beta:/same" };
  assert.notEqual(projectBriefingDialogKey(alpha, "a"), projectBriefingDialogKey(beta, "a"));
  assert.notEqual(projectBriefingDialogKey(alpha, "a"), projectBriefingDialogKey(alpha, "b"));
  assert.equal(projectBriefingDialogKey({ workspacePath: "/same", workspaceIdentity: "  " }), projectBriefingDialogKey({ workspacePath: "/same" }));
});
