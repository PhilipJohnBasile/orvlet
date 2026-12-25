// W148: New thread defaults to the project shown in the sidebar (specs/sidebar-organization.md,
// "New task"). Source Electron, disposable profile, two projects, No project active:
//   1. the global New task starts in the first sidebar project, not No project;
//   2. the sent task appears under that project row;
//   3. choosing Work outside a project in the composer still starts the next task in No project.
// Run: lane.sh app w148 -- timeout 900 node --import tsx tests/fixtures/new-thread-sidebar-project.w148.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { runRealApp, sendMessage, waitFor } from "./trd-real-app-common.mjs";

const sidebarSequence = (page) =>
  page
    .locator('[data-testid^="workspace-item-"], [data-testid^="task-item-"]')
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-testid") ?? ""),
    );

function taskFollowsProject(sequence, projectPath) {
  const index = sequence.indexOf(`workspace-item-${projectPath}`);
  return index >= 0 && Boolean(sequence[index + 1]?.startsWith("task-item-"));
}

await runRealApp({
  name: "new-thread-sidebar-project-w148",
  scope: "Source Electron app, disposable profile, scripted loopback model, two projects with No project active",
  files: {
    "~/project-beta/README.md": "# beta\n",
  },
  settings: (fixture) => {
    const conversation = join(fixture.home, ".orvlet", "workspace", "default");
    const beta = join(fixture.home, "project-beta");
    return {
      lastWorkspaceSession: [
        { kind: "local", workspacePath: conversation, workspacePurpose: "conversation" },
        { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
        { kind: "local", workspacePath: beta, workspacePurpose: "project" },
      ],
      lastActiveTabIndex: 0,
      recentProjects: [fixture.workspace, beta],
    };
  },
  async beforeLaunch(fixture) {
    await mkdir(join(fixture.home, ".orvlet", "workspace", "default"), { recursive: true });
  },
  async run({ page, fixture, check, shot, ws }) {
    const beta = join(fixture.home, "project-beta");
    await page.getByTestId(`workspace-item-${ws}`).waitFor({ timeout: 120_000 });
    await page.getByTestId(`workspace-item-${beta}`).waitFor({ timeout: 120_000 });
    await page
      .getByTestId("startup-shell")
      .waitFor({ state: "detached", timeout: 60_000 })
      .catch(() => undefined);
    await waitFor(
      async () =>
        (await page.getByTestId("composer-workspace-trigger").innerText()).includes("No project"),
      "No project active at startup",
      30_000,
    );
    await shot("01-no-project-active");

    // The global New task starts in the first sidebar project, not No project.
    await page.getByTestId("task-new-button").click();
    const chip = page.getByTestId("composer-workspace-trigger");
    await waitFor(
      async () => (await chip.innerText()).includes(basename(ws)),
      "the new draft's project chip names the first sidebar project",
      30_000,
    );
    const firstChip = (await chip.innerText()).trim();
    assert.equal(firstChip.includes("No project"), false, `draft chip: ${firstChip}`);
    await shot("02-new-thread-in-sidebar-project");
    await check("The global New task starts in the project shown in the sidebar instead of No project", {
      project: basename(ws),
      chip: firstChip,
    });

    await sendMessage(page, "A task in the sidebar project", "Done.");
    await waitFor(
      async () => taskFollowsProject(await sidebarSequence(page), ws),
      "the sent task listed under the project row",
      60_000,
    );
    await shot("03-task-under-project");
    await check("The sent task is listed under the sidebar project");

    // An explicit Work outside a project still starts the next task in No project.
    await page.getByTestId("task-new-button").click();
    await waitFor(
      async () => (await chip.innerText()).includes(basename(ws)),
      "the second draft starts in the project",
      30_000,
    );
    await chip.click();
    await page.getByTestId("composer-work-outside-project").click();
    await waitFor(
      async () => (await chip.innerText()).includes("No project"),
      "the explicit No project choice",
      30_000,
    );
    await sendMessage(page, "A task outside a project", "Done.");
    await waitFor(
      async () =>
        (await page
          .getByTestId("conversation-section")
          .locator('[data-testid^="task-item-"]')
          .count()) > 0,
      "the No project task listed under No project",
      60_000,
    );
    await shot("04-explicit-no-project-task");
    await check("Choosing Work outside a project still starts a task in No project", {
      conversationTasks: await page
        .getByTestId("conversation-section")
        .locator('[data-testid^="task-item-"]')
        .count(),
    });
  },
});
