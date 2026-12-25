import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { EnvironmentsSection } from "../src/environments/EnvironmentsSection.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import {
  RunnerEnvironmentsSettingsSection,
  type RunnerEnvironmentSettingsOperation,
  type RunnerEnvironmentSettingsProfile,
  type RunnerEnvironmentSettingsService,
  type RunnerEnvironmentSettingsSummary,
} from "../src/environments/RunnerEnvironmentsSettingsSection.row944.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
};

function makeSummary(environment: RunnerEnvironmentSettingsProfile): RunnerEnvironmentSettingsSummary {
  return {
    environment,
    identity: `ssh://${environment.host}/${environment.directory.replace(/^~\//u, "~/")}`,
    provision: null,
  };
}

function setInput(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof testDom.window.HTMLTextAreaElement
    ? testDom.window.HTMLTextAreaElement.prototype
    : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

test("runner Settings stays idle on mount and requires confirmation before provisioning", async () => {
  const profiles: RunnerEnvironmentSettingsSummary[] = [];
  const calls: string[] = [];
  let lastSave: unknown = null;
  let provisionResult: RunnerEnvironmentSettingsOperation = {
    name: "build-box",
    identity: "ssh://runner/~/runners/app",
    exitCode: 255,
    stdout: "",
    stderr: "Host key verification failed.",
    timedOut: false,
    cancelled: false,
    durationMs: 20,
  };
  const service: RunnerEnvironmentSettingsService = {
    listRunnerEnvironments: async () => [...profiles],
    saveRunnerEnvironment: async (request) => {
      const { environment } = request;
      lastSave = request;
      calls.push(`save:${environment.name}`);
      const saved = makeSummary(environment);
      const index = profiles.findIndex((profile) => profile.environment.name === environment.name);
      if (index < 0) profiles.push(saved);
      else profiles[index] = saved;
      return saved;
    },
    removeRunnerEnvironment: async ({ name }) => { calls.push(`remove:${name}`); },
    checkRunnerEnvironment: async ({ name }) => {
      calls.push(`check:${name}`);
      return { ...provisionResult, name };
    },
    provisionRunnerEnvironment: async ({ name, expectedIdentity }) => {
      calls.push(`provision:${name}:${expectedIdentity}`);
      return { ...provisionResult, name, identity: expectedIdentity };
    },
  };

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(
    <OrvletIntlProvider>
      <RunnerEnvironmentsSettingsSection service={service} />
    </OrvletIntlProvider>,
  ));
  await flush();
  const doc = testDom.window.document;
  assert.match(doc.querySelector("[data-testid=runner-environment-empty]")?.textContent ?? "", /No runner environments are configured/u);
  assert.deepEqual(calls, [], "mounting the section lists profiles but performs no remote operation");

  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=runner-environment-add]")!.click());
  await flush();
  const form = doc.querySelector<HTMLElement>("[data-testid=runner-environment-form]")!;
  assert.ok(form);
  await act(async () => {
    setInput(form.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, "build-box");
    setInput(form.querySelector<HTMLInputElement>('input[aria-label="SSH destination"]')!, "runner");
    setInput(form.querySelector<HTMLInputElement>('input[aria-label="Remote folder"]')!, "~/runners/app");
    setInput(form.querySelector<HTMLTextAreaElement>('textarea[aria-label="Setup script"]')!, "echo ready");
  });
  await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  await flush();
  assert.deepEqual(calls, ["save:build-box"]);
  const card = doc.querySelector<HTMLElement>('[data-testid="runner-environment-build-box"]')!;
  assert.match(card.textContent ?? "", /ssh:\/\/runner\/~\/runners\/app/u);

  // Use the visible Provision label to avoid relying on button order or icon markup.
  const provisionButton = [...card.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Provision")!;
  await act(async () => provisionButton.click());
  await flush();
  const confirmation = doc.querySelector<HTMLElement>("[data-testid=runner-environment-provision-confirm]")!;
  assert.match(confirmation.textContent ?? "", /ssh:\/\/runner\/~\/runners\/app/u);
  assert.match(confirmation.textContent ?? "", /Remote folder:\s*~\/runners\/app/u);
  assert.match(confirmation.textContent ?? "", /echo ready/u);
  assert.deepEqual(calls, ["save:build-box"], "opening the review does not provision anything");
  const confirm = [...confirmation.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Confirm provision")!;
  await act(async () => confirm.click());
  await flush();
  assert.deepEqual(calls, ["save:build-box", "provision:build-box:ssh://runner/~/runners/app"]);
  assert.match(doc.querySelector("[data-testid=runner-environment-operation]")?.textContent ?? "", /failed \(exit code 255\)/u);
  assert.match(doc.querySelector("[data-testid=runner-environment-operation]")?.textContent ?? "", /Host key verification failed/u);
  assert.equal(
    doc.querySelector('[data-testid="runner-environment-build-box-setup"]')?.textContent,
    "No repository · Setup script: 1 line",
    "the card summarizes the configured repository and setup",
  );

  // Check connection: the Host's real result is shown, a success as completed.
  provisionResult = { ...provisionResult, exitCode: 0, stdout: "system=Darwin arm64\nfolder=exists\n", stderr: "" };
  const cardNow = () => doc.querySelector<HTMLElement>('[data-testid="runner-environment-build-box"]')!;
  const check = [...cardNow().querySelectorAll("button")].find((button) => button.textContent?.trim() === "Check connection")!;
  await act(async () => check.click());
  await flush();
  assert.equal(calls.at(-1), "check:build-box");
  assert.match(doc.querySelector("[data-testid=runner-environment-operation]")?.textContent ?? "", /build-box: completed.*folder=exists/su);

  // Edit: the form opens with the saved values and saves against the identity the user saw.
  const edit = cardNow().querySelector<HTMLButtonElement>('button[aria-label="Edit build-box"]')!;
  await act(async () => edit.click());
  await flush();
  const editForm = doc.querySelector<HTMLElement>("[data-testid=runner-environment-form]")!;
  assert.equal(editForm.querySelector<HTMLInputElement>('input[aria-label="Remote folder"]')!.value, "~/runners/app");
  await act(async () => {
    setInput(editForm.querySelector<HTMLInputElement>('input[aria-label="Repository"]')!, "/srv/git/app.git");
    setInput(editForm.querySelector<HTMLInputElement>('input[aria-label="Branch or tag"]')!, "main");
  });
  await act(async () => editForm.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  await flush();
  assert.equal(calls.at(-1), "save:build-box");
  assert.deepEqual(lastSave, {
    environment: { name: "build-box", host: "runner", directory: "~/runners/app", repository: "/srv/git/app.git", ref: "main", setup: "echo ready" },
    replace: true,
    expectedIdentity: "ssh://runner/~/runners/app",
  });
  assert.equal(
    doc.querySelector('[data-testid="runner-environment-build-box-setup"]')?.textContent,
    "Repository: /srv/git/app.git (main) · Setup script: 1 line",
  );

  // Remove: a confirmation that names the identity and says the runner is untouched.
  const remove = cardNow().querySelector<HTMLButtonElement>('button[aria-label="Remove build-box"]')!;
  await act(async () => remove.click());
  await flush();
  const removal = doc.querySelector<HTMLElement>("[data-testid=runner-environment-remove-confirm]")!;
  assert.match(removal.textContent ?? "", /ssh:\/\/runner\/~\/runners\/app/u);
  assert.match(removal.textContent ?? "", /nothing on the runner will be deleted/u);
  assert.equal(calls.at(-1), "save:build-box", "opening the confirmation removes nothing");
  const confirmRemove = [...removal.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Remove profile")!;
  await act(async () => confirmRemove.click());
  await flush();
  assert.equal(calls.at(-1), "remove:build-box");

  await act(async () => root.unmount());
});

test("Edit keeps the profile name, so a rename is never sent as an edit of another profile", async () => {
  const saved = makeSummary({ name: "alpha", host: "runner", directory: "~/runners/app" });
  const saves: unknown[] = [];
  const service: RunnerEnvironmentSettingsService = {
    listRunnerEnvironments: async () => [saved],
    saveRunnerEnvironment: async (request) => {
      saves.push(request);
      return makeSummary(request.environment);
    },
    removeRunnerEnvironment: async () => undefined,
    checkRunnerEnvironment: async () => { throw new Error("not called"); },
    provisionRunnerEnvironment: async () => { throw new Error("not called"); },
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(
    <OrvletIntlProvider>
      <RunnerEnvironmentsSettingsSection service={service} />
    </OrvletIntlProvider>,
  ));
  await flush();
  const doc = testDom.window.document;
  await act(async () => doc.querySelector<HTMLButtonElement>('button[aria-label="Edit alpha"]')!.click());
  await flush();
  const form = doc.querySelector<HTMLElement>("[data-testid=runner-environment-form]")!;
  const nameInput = form.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  assert.equal(nameInput.readOnly, true, "the name keys receipts, runner tasks, routines and RemoteExec, so Edit cannot change it");
  assert.match(form.textContent ?? "", /To rename it, add an environment with the new name and remove this one/u);
  await act(async () => {
    setInput(nameInput, "beta");
    setInput(form.querySelector<HTMLInputElement>('input[aria-label="Description"]')!, "Edited");
  });
  await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  await flush();
  assert.deepEqual(saves, [{
    environment: { name: "alpha", host: "runner", directory: "~/runners/app", description: "Edited" },
    replace: true,
    expectedIdentity: saved.identity,
  }]);

  // Add still takes a new name.
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=runner-environment-add]")!.click());
  await flush();
  const addForm = doc.querySelector<HTMLElement>("[data-testid=runner-environment-form]")!;
  assert.equal(addForm.querySelector<HTMLInputElement>('input[aria-label="Name"]')!.readOnly, false);
  await act(async () => root.unmount());
});

test("Settings > Environments shows runner environments with and without a local project", async () => {
  const calls: string[] = [];
  const environmentService = {
    listRunnerEnvironments: async () => {
      calls.push("listRunnerEnvironments");
      return [];
    },
    getProjectEnvironment: async (ref: { workspacePath: string }) => {
      calls.push(`getProjectEnvironment:${ref.workspacePath}`);
      return {
        workspaceKey: ref.workspacePath,
        workspacePath: ref.workspacePath,
        file: { status: "missing", filePath: `${ref.workspacePath}/.orvlet/environment.toml` },
        trust: "untrusted",
        autoVerify: false,
        missingSecrets: [],
        folderTrusted: true,
      };
    },
    listRuns: async () => [],
    onDidChangeRun: () => ({ dispose() {} }),
  };
  for (const name of ["saveRunnerEnvironment", "removeRunnerEnvironment", "checkRunnerEnvironment", "provisionRunnerEnvironment"]) {
    (environmentService as Record<string, unknown>)[name] = async () => {
      calls.push(name);
      throw new Error(`${name} must not run on mount`);
    };
  }
  const services = { environmentService } as unknown as IServiceAccessor;
  const platform = { openInFileManager: async () => undefined } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = async (workspacePath: string | null) => {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <ServiceProvider services={services}>
            <EnvironmentsSection workspacePath={workspacePath} workspaceIdentity={null} />
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
    await flush();
  };
  const doc = testDom.window.document;

  await render(null);
  assert.ok(doc.querySelector("[data-testid=environments-settings-unavailable]"), "no local project is open");
  assert.match(doc.body.textContent ?? "", /Runner environments/u);
  assert.ok(doc.querySelector("[data-testid=runner-environment-empty]"), "the runner subsection is reachable without a project");
  assert.ok(doc.querySelector("[data-testid=runner-environment-add]"));
  assert.deepEqual(calls, ["listRunnerEnvironments"], "mount lists profiles and performs no runner operation");

  calls.length = 0;
  await render("/tmp/project-row944");
  assert.ok(doc.querySelector("[data-testid=environments-settings]"), "the project-local editor still renders");
  assert.ok(doc.querySelector("[data-testid=environments-create-file]"), "the project-local controls still work");
  assert.ok(doc.querySelector("[data-testid=runner-environment-empty]"));
  assert.ok(calls.includes("getProjectEnvironment:/tmp/project-row944"));
  assert.ok(calls.every((call) => call === "listRunnerEnvironments" || call.startsWith("getProjectEnvironment:")), calls.join(", "));

  await act(async () => root.unmount());
});

test("row 1668: the code mode switch and Node command are saved per runner and switching off removes codeMode", async () => {
  let current = makeSummary({ name: "box", host: "runner", directory: "~/work", description: "Build box" });
  const saves: Array<{ environment: RunnerEnvironmentSettingsProfile }> = [];
  let refuseNext: string | null = null;
  const service: RunnerEnvironmentSettingsService = {
    listRunnerEnvironments: async () => [current],
    saveRunnerEnvironment: async (request) => {
      if (refuseNext) {
        const message = refuseNext;
        refuseNext = null;
        throw new Error(message);
      }
      saves.push(request);
      current = makeSummary(request.environment);
      return current;
    },
    removeRunnerEnvironment: async () => undefined,
    checkRunnerEnvironment: async () => { throw new Error("not called"); },
    provisionRunnerEnvironment: async () => { throw new Error("not called"); },
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(
    <OrvletIntlProvider>
      <RunnerEnvironmentsSettingsSection service={service} />
    </OrvletIntlProvider>,
  ));
  await flush();
  const doc = testDom.window.document;
  assert.equal(doc.querySelector('[data-testid="runner-environment-box-code-mode"]'), null, "no code-mode line while it is off");
  const openEdit = async () => {
    await act(async () => doc.querySelector<HTMLButtonElement>('button[aria-label="Edit box"]')!.click());
    await flush();
    return doc.querySelector<HTMLElement>("[data-testid=runner-environment-form]")!;
  };
  const codeSwitch = (form: HTMLElement) => form.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Run code mode on this runner"]')!;
  const nodeInput = (form: HTMLElement) => form.querySelector<HTMLInputElement>('input[aria-label="Node command on runner"]')!;
  const submit = async (form: HTMLElement) => {
    await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await flush();
  };

  let form = await openEdit();
  assert.equal(codeSwitch(form).getAttribute("aria-checked"), "false", "code mode is off by default");
  assert.equal(nodeInput(form).placeholder, "node");
  await act(async () => codeSwitch(form).click());
  await act(async () => setInput(nodeInput(form), " /opt/node22/bin/node "));
  assert.equal(codeSwitch(form).getAttribute("aria-checked"), "true");
  await submit(form);
  assert.deepEqual(saves.at(-1)?.environment, {
    name: "box", host: "runner", directory: "~/work", codeMode: true, nodeCommand: "/opt/node22/bin/node", description: "Build box",
  });
  assert.equal(
    doc.querySelector('[data-testid="runner-environment-box-code-mode"]')?.textContent,
    "Code mode: on (Node: /opt/node22/bin/node)",
  );

  // The Host's validator refusal is shown in the form; the dialog stays open.
  form = await openEdit();
  assert.equal(codeSwitch(form).getAttribute("aria-checked"), "true", "the saved switch state is loaded");
  assert.equal(nodeInput(form).value, "/opt/node22/bin/node");
  refuseNext = "nodeCommand: Use a command without shell special characters";
  await act(async () => setInput(nodeInput(form), "node; rm -rf ~"));
  await submit(form);
  assert.match(form.querySelector('[role="alert"]')?.textContent ?? "", /nodeCommand: Use a command without shell special characters/u);
  assert.equal(saves.length, 1, "the refused save was not recorded");

  // Switching off removes codeMode; the Node command is kept.
  await act(async () => setInput(nodeInput(form), "/opt/node22/bin/node"));
  await act(async () => codeSwitch(form).click());
  await submit(form);
  assert.deepEqual(saves.at(-1)?.environment, {
    name: "box", host: "runner", directory: "~/work", nodeCommand: "/opt/node22/bin/node", description: "Build box",
  });
  assert.equal(doc.querySelector('[data-testid="runner-environment-box-code-mode"]'), null);
  await act(async () => root.unmount());
});
