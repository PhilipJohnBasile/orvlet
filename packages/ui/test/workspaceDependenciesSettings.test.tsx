import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { WorkspaceDependenciesSection } from "../src/settings/WorkspaceDependenciesSection.js";
import { testDom } from "./domGlobals.js";

function status(
  healthy: boolean,
  directory = "/host-data/workspace-dependencies/managed-runtimes",
) {
  return {
    supported: true,
    platform: "darwin-arm64",
    directory,
    runtimes: [
      {
        id: "node" as const,
        name: "Node.js",
        desiredVersion: "24.21.0",
        installedVersion: healthy ? "24.21.0" : null,
        healthy,
      },
      {
        id: "python" as const,
        name: "Python",
        desiredVersion: "3.12.14",
        installedVersion: healthy ? "3.12.14" : null,
        healthy,
      },
    ],
  };
}

test("Settings requires confirmation before install or reset reaches the Host service", async () => {
  const calls: string[] = [];
  const service = {
    getStatus: async () => status(false),
    install: async () => {
      calls.push("install");
      return status(true);
    },
    reset: async () => {
      calls.push("reset");
      return status(false);
    },
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const flush = async () => {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  };
  const button = (testId: string) =>
    testDom.window.document.body.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <WorkspaceDependenciesSection service={service} />
        </OrvletIntlProvider>,
      ),
    );
    await flush();
    assert.deepEqual(calls, []);
    assert.match(container.textContent ?? "", /Not installed · pinned version 24\.21\.0/u);

    await act(async () => button("settings-workspace-dependencies-install").click());
    assert.deepEqual(calls, [], "opening the dialog does not start a download");
    assert.match(
      testDom.window.document.body.textContent ?? "",
      /These downloaded executables will run/u,
    );
    await act(async () => button("settings-workspace-dependencies-install-confirm").click());
    await flush();
    assert.deepEqual(calls, ["install"]);
    assert.match(container.textContent ?? "", /Managed runtimes are ready/u);

    await act(async () => button("settings-workspace-dependencies-reset").click());
    assert.deepEqual(calls, ["install"], "opening the reset dialog does not remove files");
    assert.match(
      testDom.window.document.body.textContent ?? "",
      /remove the managed Node\.js and Python files/u,
    );
    await act(async () => button("settings-workspace-dependencies-reset-confirm").click());
    await flush();
    assert.deepEqual(calls, ["install", "reset"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a late runtime result cannot replace status after switching to another Host", async () => {
  let resolveInstall: ((value: ReturnType<typeof status>) => void) | undefined;
  const installResult = new Promise<ReturnType<typeof status>>((resolve) => {
    resolveInstall = resolve;
  });
  const firstHost = {
    getStatus: async () => status(false, "/first-host/runtime"),
    install: async () => installResult,
    reset: async () => status(false, "/first-host/runtime"),
  };
  const secondHost = {
    getStatus: async () => status(false, "/second-host/runtime"),
    install: async () => status(true, "/second-host/runtime"),
    reset: async () => status(false, "/second-host/runtime"),
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const flush = async () => {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  };
  const button = (testId: string) =>
    testDom.window.document.body.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
  const render = (service: typeof firstHost | typeof secondHost) => (
    <OrvletIntlProvider>
      <WorkspaceDependenciesSection service={service} />
    </OrvletIntlProvider>
  );

  try {
    await act(async () => root.render(render(firstHost)));
    await flush();
    await act(async () => button("settings-workspace-dependencies-install").click());
    await act(async () => button("settings-workspace-dependencies-install-confirm").click());

    await act(async () => root.render(render(secondHost)));
    await flush();
    assert.match(container.textContent ?? "", /\/second-host\/runtime/u);

    await act(async () => resolveInstall?.(status(true, "/first-host/runtime")));
    await flush();
    assert.match(container.textContent ?? "", /\/second-host\/runtime/u);
    assert.doesNotMatch(container.textContent ?? "", /\/first-host\/runtime/u);
  } finally {
    await act(async () => root.unmount());
  }
});
