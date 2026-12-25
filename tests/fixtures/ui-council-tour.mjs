/* eslint-disable max-lines -- The deep-dive tour keeps every destination and sub-surface in one ordered capture so the receipt is reproducible. */
// UI council deep-dive tour (specs/ui-council-hill-climb.md): one app launch, one screenshot per
// surface and sub-surface, for council scoring. Steps fail soft and record which surfaces were
// captured, so a renamed control loses one screenshot, not the tour. Scripted fixture model only.
// Run: ORVLET_TEST_OUT_DIR=/tmp/orvlet-ui-deepdive/tour-light node --import tsx tests/fixtures/ui-council-tour.mjs
import { writeFile as writeFileBytes } from "node:fs/promises";
import { assert, join, runRealApp, sendMessage } from "./trd-real-app-common.mjs";
import { FAKE_SIM_NAME, installFakeSimctl } from "./fake-simctl.mjs";

const ANSWER = "A green build signifies a successful compilation or deployment process with no errors detected during testing or validation.";
const captured = [];
const missed = [];
let fakeSimctl;

await runRealApp({
  name: "ui-council-tour",
  scope: "Source Electron app on a disposable profile: full-surface and sub-surface UI council screenshots",
  settings: {
    settingsSyncFirstRunPromptHandled: true,
    settingsMigrationBannerDismissed: true,
    themePreference: process.env.ORVLET_TEST_THEME === "dark" ? "orvlet-dark" : "orvlet-light",
  },
  files: { "src/example.ts": "export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n" },
  script: [{ text: [ANSWER] }],
  async beforeLaunch(fixture) {
    // The Device screen pane steps use a fake simctl that reports no device until the tour enables it (no simulator boots).
    fakeSimctl = await installFakeSimctl(fixture);
  },
  async run({ page, check, shot, ws }) {
    const step = async (name, fn) => {
      try {
        await fn();
        const keepFocusOrHover =
          name.includes("-focus") ||
          name.includes("-menu") ||
          name.includes("palette") ||
          name.includes("picker") ||
          name.includes("dialog") ||
          name.includes("form") ||
          name.includes("search");
        if (!keepFocusOrHover) {
          await page.mouse.move(1, 1).catch(() => {});
          await page
            .evaluate(() => {
              const el = document.activeElement;
              if (el instanceof HTMLElement && (el.tagName === "BUTTON" || el.getAttribute("role") === "tab")) {
                el.blur();
              }
            })
            .catch(() => {});
        }
        await page.waitForTimeout(700);
        await shot(name);
        captured.push(name);
      } catch (error) {
        missed.push(`${name}: ${String(error).split("\n")[0]}`);
        await page.keyboard.press("Escape").catch(() => {});
      }
    };
    const byName = (name) => page.getByRole("button", { name, exact: true }).first();
    const clickLabel = async (name) => {
      const button = page.getByRole("button", { name, exact: true }).first();
      if ((await button.count()) > 0) {
        await button.click({ timeout: 15_000 });
        return;
      }
      await page.getByText(name, { exact: true }).first().click({ timeout: 15_000 });
    };
    const closeMenu = async () => {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(150);
    };
    // A minimal valid safetensors file so Weight space has a real loaded state to inspect.
    const tensorHeader = JSON.stringify({ weight: { dtype: "F32", shape: [2, 2], data_offsets: [0, 16] } });
    const paddedHeader = tensorHeader.padEnd(tensorHeader.length + ((8 - (tensorHeader.length % 8)) % 8), " ");
    const tensorBytes = Buffer.alloc(8 + paddedHeader.length + 16);
    tensorBytes.writeBigUInt64LE(BigInt(paddedHeader.length), 0);
    tensorBytes.write(paddedHeader, 8, "utf8");
    [0.25, 0.5, 0.75, 1].forEach((value, index) => tensorBytes.writeFloatLE(value, 8 + paddedHeader.length + index * 4));
    await writeFileBytes(join(ws, "tiny.safetensors"), tensorBytes);

    const clickIndex = async (name) => {
      await page.getByTestId("settings-page-index").getByRole("button", { name, exact: true }).click({ timeout: 15_000 });
    };
    const openPalette = async () => {
      await closeMenu();
      await page.getByText("Command palette", { exact: true }).first().click({ timeout: 15_000 });
      await page.getByPlaceholder("Search actions, tasks, or files").waitFor({ timeout: 15_000 });
    };

    // ---- Workspace and conversation -------------------------------------------------------
    await step("01-draft", async () => {
      await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
    });
    await step("02-conversation", async () => {
      await sendMessage(page, "In one sentence, what does a green build mean?", ANSWER, 240_000);
    });
    await step("02b-conversation-focus", async () => {
      await page.getByTestId("v4-composer-input").focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await page.waitForTimeout(250);
    });
    await step("02a-header-panels-menu", async () => {
      await page.getByTestId("workspace-tools-menu").click({ timeout: 15_000 });
      await page.getByTestId("workspace-tools-menu-run-debug").waitFor({ timeout: 15_000 });
    });
    await closeMenu();
    await step("03-code", async () => {
      await byName("Code").click({ timeout: 15_000 });
      await page.getByTestId("workspace-editor-welcome").waitFor({ timeout: 30_000 });
    });
    await step("04-terminal", async () => {
      await byName("Chat").click({ timeout: 15_000 });
      await page.getByTestId("terminal-toggle").click({ timeout: 15_000 });
      await page.getByRole("button", { name: "New terminal", exact: true }).waitFor({ timeout: 30_000 });
      await page.waitForTimeout(1200);
    });
    await step("04a-terminal-second-tab", async () => {
      await page.getByRole("button", { name: "New terminal", exact: true }).click({ timeout: 15_000 });
      await page.waitForTimeout(600);
    });
    await step("04b-terminal-clips", async () => {
      await page.getByRole("button", { name: "Terminal tools", exact: true }).click({ timeout: 15_000 });
      await page.getByRole("menuitem", { name: "Clips…", exact: true }).click({ timeout: 15_000 });
      await page.getByTestId("terminal-clips").waitFor({ timeout: 15_000 });
    });
    await closeMenu();
    await step("05-command-palette", async () => {
      await page.getByTestId("terminal-toggle").click({ timeout: 15_000 }).catch(() => {});
      await openPalette();
    });
    for (const [shotName, scope] of [
      ["05a-palette-actions", "Actions"],
      ["05b-palette-tasks", "Tasks"],
      ["05c-palette-files", "Files"],
      ["05d-palette-terminals", "Terminals"],
    ]) {
      await step(shotName, async () => {
        await openPalette();
        await page.getByRole("tab", { name: scope, exact: true }).click({ timeout: 15_000 });
        await page.waitForTimeout(250);
      });
    }
    await step("05e-palette-settings-search", async () => {
      await openPalette();
      await page.getByPlaceholder("Search actions, tasks, or files").fill("theme");
      await page.waitForTimeout(500);
    });
    await closeMenu();

    await step("06-conversation-summary", async () => {
      await page.getByTestId("turn-brief-toggle").click({ timeout: 15_000 });
      await page.getByTestId("turn-brief-controls").waitFor({ timeout: 15_000 });
    });
    await step("06b-conversation-activity", async () => {
      await page.getByTestId("turn-brief-toggle").click({ timeout: 15_000 }).catch(() => {});
      await page.getByText("Activity & checks", { exact: false }).first().click({ timeout: 15_000 });
      await page.getByTestId("task-walkthrough-card").waitFor({ timeout: 15_000 });
    });
    await step("06c-conversation-options", async () => {
      await page.getByText("Activity & checks", { exact: false }).first().click({ timeout: 15_000 }).catch(() => {});
      await page.getByRole("button", { name: "Options", exact: true }).first().click({ timeout: 15_000 });
      await page.waitForTimeout(300);
    });
    await step("06d-conversation-model-picker", async () => {
      await closeMenu();
      await page.getByTestId("chat-model-select-trigger").filter({ visible: true }).first().click({ timeout: 15_000 });
      await page.locator('[role="listbox"], [role="menu"], [data-testid^="chat-model-select-section"]').first().waitFor({ timeout: 10_000 }).catch(() => {});
      await page.waitForTimeout(400);
    });
    await step("06e-conversation-permission-menu", async () => {
      await closeMenu();
      // Stable hook, not the visible label: the chip shows "Ask before changes" in some builds and only an icon
      // (aria-label "Current mode: ...") in others (phase 3b vs the round 1 label fix).
      await page.getByTestId("chat-mode-select-trigger").first().click({ timeout: 15_000 });
      await page.locator('[data-testid^="chat-mode-select-item"]').first().waitFor({ timeout: 10_000 });
      await page.waitForTimeout(500);
    });
    await closeMenu();

    // ---- Settings -------------------------------------------------------------------------
    await step("07-settings-general", async () => {
      await page.getByTestId("task-settings-button").click({ timeout: 15_000 });
      await page.getByText("Back to workspace").waitFor({ timeout: 30_000 });
      await page.getByRole("heading", { name: "General", exact: true }).first().waitFor({ timeout: 15_000 });
    });
    await step("07a-settings-focus", async () => {
      await page.getByTestId("settings-section-nav-general").focus();
      await page.keyboard.press("Tab");
      await page.waitForTimeout(250);
    });
    await step("07b-settings-general-lower", async () => {
      await page.mouse.wheel(0, 1400);
      await page.waitForTimeout(400);
    });
    await step("07c-settings-general-bottom", async () => {
      await page.mouse.wheel(0, 2400);
      await page.waitForTimeout(400);
    });

    await step("08-settings-appearance", async () => {
      await clickLabel("Appearance");
      await page.getByRole("heading", { name: "Appearance", exact: true }).first().waitFor({ timeout: 15_000 });
    });
    for (const [shotName, label] of [
      ["08a-appearance-conversation", "Conversation"],
      ["08b-appearance-code", "Code"],
      ["08c-appearance-editor", "Editor"],
    ]) {
      await step(shotName, async () => {
        await page.getByRole("tab", { name: label, exact: true }).first().click({ timeout: 15_000 });
        await page.waitForTimeout(400);
      });
    }
    await step("08d-appearance-interface", async () => {
      await page.getByRole("tab", { name: "Interface", exact: true }).first().click({ timeout: 15_000 });
    });

    await step("09-settings-privacy", async () => {
      await clickLabel("Privacy & data");
      await page.getByRole("heading", { name: "Privacy & data", exact: true }).first().waitFor({ timeout: 15_000 });
    });
    await step("09b-settings-privacy-lower", async () => {
      await page.mouse.wheel(0, 1200);
      await page.waitForTimeout(400);
    });

    for (const [shotName, label] of [
      ["09c-privacy-storage", "Data & storage"],
      ["09d-privacy-import", "Import & migration"],
      ["09e-privacy-secrets", "Secrets"],
    ]) {
      await step(shotName, async () => {
        await clickLabel("Privacy & data");
        await page.waitForTimeout(300);
        await clickIndex(label);
        await page.waitForTimeout(600);
      });
    }
    await step("10-settings-keyboard", async () => {
      await clickLabel("Keyboard");
      await page.getByRole("heading", { name: "Keyboard", exact: true }).first().waitFor({ timeout: 15_000 });
    });
    for (const [shotName, label] of [
      ["10a-keyboard-composer", "Composer"],
      ["10b-keyboard-view-find", "View and find"],
      ["10c-keyboard-voice", "Voice"],
    ]) {
      await step(shotName, async () => {
        await clickLabel("Keyboard");
        await page.waitForTimeout(300);
        await clickIndex(label);
        await page.waitForTimeout(600);
      });
    }
    await step("11-settings-about", async () => {
      await clickLabel("About");
      await page.getByRole("heading", { name: "About", exact: true }).first().waitFor({ timeout: 15_000 });
    });
    await step("12-settings-advanced", async () => {
      await clickLabel("Advanced");
      await page.getByTestId("settings-advanced").waitFor({ timeout: 15_000 });
    });
    for (const [shotName, label] of [
      ["12a-advanced-hooks", "Hooks"],
      ["12b-advanced-engine-api", "Engine API"],
      ["12c-advanced-share-setup", "Share my setup"],
      ["12d-advanced-agent-behavior", "Agent behavior"],
      ["12e-advanced-audit-log", "Audit log"],
      ["12f-advanced-experimental", "Experimental"],
      ["12g-advanced-app-cli", "App CLI"],
      ["12h-advanced-sidecars", "Sidecars"],
      ["12i-advanced-diagnostics", "Diagnostics"],
    ]) {
      await step(shotName, async () => {
        await clickLabel("Advanced");
        await page.waitForTimeout(300);
        if (label === "Hooks") {
          await page.getByTestId("settings-advanced-open-hooks").click({ timeout: 15_000 });
        } else {
          await clickIndex(label);
        }
        await page.waitForTimeout(700);
      });
    }
    await step("13-settings-index", async () => {
      await clickLabel("All settings");
      await page.getByTestId("settings-index").waitFor({ timeout: 15_000 });
    });
    await step("13b-settings-index-search", async () => {
      await page.getByTestId("settings-index-search").fill("model");
      await page.waitForTimeout(500);
    });
    await step("14-back-to-workspace", async () => {
      await page.getByText("Back to workspace").click({ timeout: 15_000 });
      await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
    });

    // ---- Side pane tabs and the device pane (clean-pro phase 4) ------------------------------
    const landing = () => page.getByTestId("workbench-tools-landing");
    const openSurface = async (label) => {
      if (!(await landing().isVisible().catch(() => false))) {
        await page.getByTestId("side-pane-more-actions").click({ timeout: 15_000 });
        await page.getByTestId("side-pane-menu-open-surface").click({ timeout: 15_000 });
        await landing().waitFor({ timeout: 15_000 });
      }
      await landing().getByRole("button", { name: label, exact: true }).click({ timeout: 15_000 });
    };
    await step("14a-side-pane-open-a-surface", async () => {
      await page.getByTestId("side-pane-toggle").first().click({ timeout: 15_000 });
      await landing().waitFor({ timeout: 30_000 });
    });
    await step("14b-side-pane-changes", async () => {
      await openSurface("Changes");
      await page.getByTestId("session-activity-bar").waitFor({ timeout: 30_000 });
    });
    await step("14c-side-pane-files", async () => {
      await openSurface("Files");
    });
    const backAfterFiles = page.getByText("Back to tasks", { exact: true }).first();
    if (await backAfterFiles.isVisible().catch(() => false)) {
      await backAfterFiles.click({ timeout: 15_000 });
      await page.waitForTimeout(250);
    }
    await step("14d-side-pane-browser", async () => {
      await openSurface("New page");
    });
    await step("14e-side-pane-canvases", async () => {
      await openSurface("Whiteboard");
    });
    await step("14f-side-pane-overflow-menu", async () => {
      await page.getByTestId("side-pane-more-actions").click({ timeout: 15_000 });
      await page.getByTestId("side-pane-menu-open-surface").waitFor({ timeout: 15_000 });
    });
    await closeMenu();
    await step("14f2-palette-side-pane-entries", async () => {
      try {
        // The sidebar shows the file tree here (no "Command palette" row): go back to the task list first.
        await closeMenu();
        const back = page.getByText("Back to tasks", { exact: true }).first();
        if (await back.isVisible().catch(() => false)) await back.click({ timeout: 15_000 });
        await openPalette();
        await page.getByPlaceholder("Search actions, tasks, or files").fill("Side pane:");
        await page.waitForTimeout(600);
        for (const title of ["Side pane: Open a panel", "Side pane: Split right", "Side pane: Split down"]) {
          await page.getByText(title, { exact: true }).first().waitFor({ timeout: 10_000 });
        }
      } catch (error) {
        await shot("14f2-failure-evidence");
        throw error;
      }
    });
    await closeMenu();
    await step("14f3-side-pane-search-tabs", async () => {
      // Search tabs (the tab overview) is an entry of More pane actions at every pane width.
      await page.getByTestId("side-pane-more-actions").click({ timeout: 15_000 });
      await page.getByTestId("side-pane-menu-tab-overview").click({ timeout: 15_000 });
      await page.getByPlaceholder("Search tabs").first().waitFor({ timeout: 15_000 });
    });
    await closeMenu();
    await step("14g-side-pane-device-empty", async () => {
      await page.locator("[data-side-pane-add-trigger]").first().click({ timeout: 15_000 });
      await page.locator('[data-side-pane-add-item="device-screen"]').click({ timeout: 15_000 });
      await page.getByTestId("device-screen-list").waitFor({ timeout: 30_000 });
    });
    await step("14h-side-pane-device-pane", async () => {
      await fakeSimctl.enable();
      await page.getByTestId("device-screen-list").getByRole("button", { name: "Refresh", exact: true }).click({ timeout: 15_000 });
      await page.getByTestId("device-screen-list").getByRole("button").filter({ hasText: FAKE_SIM_NAME }).first().click({ timeout: 30_000 });
      await page.getByTestId("simulator-controls").waitFor({ timeout: 60_000 });
    });
    await step("14i-side-pane-device-tools-drawer", async () => {
      await page.getByTestId("simulator-tools-toggle").click({ timeout: 15_000 });
      await page.getByTestId("simulator-tools-drawer").waitFor({ timeout: 15_000 });
      await page.getByTestId("simulator-tools-appearance-light").waitFor({ timeout: 30_000 });
    });
    await fakeSimctl.disable();
    // Collapse the pane again so the later destinations are captured as they were in the baseline.
    await page.getByTestId("side-pane-toggle").first().click({ timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(400);

    // ---- Studio ---------------------------------------------------------------------------
    await step("15-studio-home", async () => {
      await page.getByTestId("sidebar-destination-studio").click({ timeout: 15_000 });
      await page.getByTestId("studio-home").waitFor({ timeout: 60_000 });
    });
    for (const [shotName, id] of [
      ["15a-studio-better", "better"],
      ["15b-studio-smaller", "smaller"],
      ["15c-studio-combine", "combine"],
      ["15d-studio-compare", "compare"],
      ["15e-studio-convert", "convert"],
      ["15f-studio-scratch", "scratch"],
    ]) {
      await step(shotName, async () => {
        await page.getByTestId(`studio-outcome-${id}`).click({ timeout: 15_000 });
        await page.waitForTimeout(500);
      });
      await page.getByRole("button", { name: "Choose a different outcome", exact: true }).click({ timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(250);
    }
    await step("15g-studio-project", async () => {
      const rail = page.getByTestId("studio-rail");
      await page.getByTestId("studio-new-project-toggle").click({ timeout: 15_000 });
      await rail.getByLabel("Name").fill("Council project");
      await rail.getByLabel("Goal").fill("Answer support questions with a local model");
      await page.getByTestId("studio-create-project").click({ timeout: 15_000 });
      await page.getByTestId("studio-project-title").waitFor({ timeout: 15_000 });
    });

    // ---- Models ---------------------------------------------------------------------------
    await step("16-models-local", async () => {
      await page.getByTestId("sidebar-destination-models").click({ timeout: 15_000 });
      await page.getByRole("heading", { name: "Local models", exact: true }).first().waitFor({ timeout: 30_000 });
      await page.waitForTimeout(1000);
    });
    await step("16a-models-local-keep-running", async () => {
      await clickIndex("Keep running after quit");
      await page.waitForTimeout(500);
    });
    await step("16b-models-local-managed", async () => {
      await page.getByRole("button", { name: "Managed engines", exact: true }).click({ timeout: 15_000 });
      await page.waitForTimeout(500);
    });
    await step("16c-models-local-memory", async () => {
      await page.getByRole("button", { name: "Memory leases", exact: true }).click({ timeout: 15_000 });
      await page.waitForTimeout(500);
    });
    await step("17-models-library", async () => {
      await clickLabel("Model library");
      await page.getByTestId("model-library-tab-library").waitFor({ timeout: 30_000 });
      await page.getByRole("heading", { name: "Model library", exact: true }).first().scrollIntoViewIfNeeded();
      await page.waitForTimeout(1000);
    });
    let activeModelParent = "Model library";
    for (const [shotName, parentLabel, tab] of [
      ["17a-library-browse", "Model library", "browse"],
      ["17b-library-downloads", "Model library", "downloads"],
      ["17c-library-images", "Media & analysis", "images"],
      ["17d-library-3d", "Media & analysis", "scenes3d"],
      ["17e-library-image-analysis", "Media & analysis", "image-analysis"],
      ["17k-library-text-analysis", "Media & analysis", "text-analysis"],
      ["17f-library-train", "Training & lab", "train"],
      ["17l-library-specialists", "Training & lab", "specialists"],
      ["17h-library-papers", "Training & lab", "papers"],
      ["17j-library-relevance", "Training & lab", "relevance"],
      ["17m-library-engine", "Engine", "engine"],
      ["17i-library-engine-builds", "Engine", "engine-builds"],
      ["17g-library-family-health", "Engine", "family-health"],
    ]) {
      await step(shotName, async () => {
        if (parentLabel !== activeModelParent) {
          await clickLabel(parentLabel);
          activeModelParent = parentLabel;
        }
        await page.getByTestId(`model-library-tab-${tab}`).click({ timeout: 15_000 });
        await page.waitForTimeout(600);
      });
    }
    await step("17n-engine-api", async () => {
      await clickLabel("Engine API");
      await page.getByTestId("engine-api-coding-tools").waitFor({ timeout: 15_000 });
      await page.waitForTimeout(500);
    });
    await step("18-models-weight-space", async () => {
      await clickLabel("Weight space");
      await page.getByTestId("weight-space-section").waitFor({ timeout: 15_000 });
    });
    await step("18a-weight-space-loaded", async () => {
      await page.getByTestId("weight-space-file").fill(join(ws, "tiny.safetensors"));
      await page.getByRole("button", { name: "Load weights", exact: true }).click({ timeout: 15_000 });
      await page.getByTestId("weight-space-file-summary").waitFor({ timeout: 60_000 });
    });
    for (const [shotName, mode] of [
      ["18b-weight-space-fix", "fix"],
      ["18c-weight-space-improve", "improve"],
      ["18d-weight-space-read", "read"],
    ]) {
      await step(shotName, async () => {
        await page.getByTestId(`weight-space-mode-${mode}`).click({ timeout: 15_000 });
        await page.waitForTimeout(400);
      });
    }
    await step("19-models-settings", async () => {
      await clickLabel("Model settings");
      await page.getByRole("heading", { name: "Model settings", exact: true }).first().waitFor({ timeout: 30_000 });
      await page.waitForTimeout(1000);
    });
    await step("19a-models-settings-add-provider", async () => {
      await page.getByTestId("model-provider-add-provider-button").click({ timeout: 15_000 });
      await page.waitForTimeout(700);
    });
    await closeMenu();
    for (const [shotName, label] of [
      ["19b-models-settings-defaults", "Default models"],
      ["19c-models-settings-visible", "Visible models"],
      ["19d-models-settings-approval", "Approval reviewer"],
    ]) {
      await step(shotName, async () => {
        await clickLabel("Model settings");
        await page.waitForTimeout(300);
        await clickIndex(label);
        await page.waitForTimeout(600);
      });
    }
    await step("20-models-evaluations", async () => {
      await clickLabel("Evaluations");
      await page.getByRole("heading", { name: "Evaluations", exact: true }).first().waitFor({ timeout: 30_000 });
      await page.waitForTimeout(1000);
    });
    await step("20a-evaluations-judges", async () => {
      await page.getByRole("button", { name: "Judges", exact: true }).click({ timeout: 15_000 });
      await page.waitForTimeout(500);
    });
    await step("21-compare-models", async () => {
      await clickLabel("Compare models");
      await page.getByTestId("model-comparisons").waitFor({ timeout: 15_000 });
      await page.waitForTimeout(800);
    });
    await step("21a-compare-leaderboard", async () => {
      await page.getByRole("tab", { name: "Leaderboard", exact: true }).or(page.getByRole("button", { name: "Leaderboard", exact: true })).first().click({ timeout: 15_000 });
      await page.waitForTimeout(700);
    });
    // Settings and Models sit beside the one app sidebar: choosing a destination there leaves Settings (phase 5).
    await step("22-sidebar-leaves-settings", async () => {
      await page.getByTestId("sidebar-destination-rooms").click({ timeout: 15_000 });
      await page.getByTestId("rooms-view").waitFor({ timeout: 30_000 });
    });

    // ---- Tools ----------------------------------------------------------------------------
    await step("23-rooms", async () => {
      await page.getByTestId("sidebar-destination-rooms").click({ timeout: 15_000 });
      await page.getByTestId("rooms-view").waitFor({ timeout: 15_000 });
      await page.waitForTimeout(800);
    });
    await step("23a-rooms-new-dialog", async () => {
      await page.getByTestId("rooms-new").click({ timeout: 15_000 });
      await page.getByTestId("room-setup-dialog").waitFor({ timeout: 15_000 });
    });
    await step("23b-rooms-room", async () => {
      await page.getByTestId("room-title").fill("Design review");
      await page.getByTestId("room-topic").fill("Should the next release keep the current permission defaults?");
      await page.getByTestId("room-setup-save").click({ timeout: 15_000 });
      await page.getByTestId("room-detail").waitFor({ timeout: 60_000 });
    });
    await closeMenu();
    await step("24-work-chat", async () => {
      await page.getByTestId("sidebar-destination-work-chat").click({ timeout: 15_000 });
      await page
        .locator('[data-testid="work-chat-panel"], [data-testid="work-chat-unavailable"]')
        .first()
        .waitFor({ timeout: 30_000 });
      await page.waitForTimeout(800);
    });
    await step("24a-work-chat-new-form", async () => {
      await page.getByTestId("work-chat-new-channel").click({ timeout: 15_000 });
      await page.waitForTimeout(500);
    });
    await step("24b-work-chat-channel", async () => {
      await page.getByLabel("Title of a new room").fill("general");
      await page.getByRole("button", { name: "Create room", exact: true }).click({ timeout: 15_000 });
      await page.getByTestId("work-chat-theme-select").waitFor({ timeout: 60_000 });
    });
    await step("25-schedules", async () => {
      await page.getByTestId("sidebar-destination-automations").click({ timeout: 15_000 });
      await page.getByText("Idle-time tasks", { exact: true }).first().waitFor({ timeout: 15_000 });
      await page.waitForTimeout(800);
    });
    await step("25a-schedules-workflows", async () => {
      await page.getByRole("tab", { name: "Workflows", exact: true }).click({ timeout: 15_000 });
      await page.waitForTimeout(600);
    });
    await step("25b-schedules-create-menu", async () => {
      await page.getByRole("tab", { name: "Scheduled tasks", exact: true }).click({ timeout: 15_000 });
      await page.getByTestId("automation-create-menu").click({ timeout: 15_000 });
      await page.waitForTimeout(400);
    });
    await step("25c-schedules-new-editor", async () => {
      await closeMenu();
      await page.getByTestId("automation-create-manually").click({ timeout: 15_000 });
      await page.waitForTimeout(800);
    });
    await step("26-agent-manager-list", async () => {
      await page.getByTestId("sidebar-destination-agent-manager").click({ timeout: 15_000 });
      await page.getByTestId("agent-manager").waitFor({ timeout: 15_000 });
      await page.waitForTimeout(800);
    });
    await step("26a-agent-manager-board", async () => {
      await page.getByTestId("agent-manager-layout-board").click({ timeout: 15_000 });
      await page.waitForTimeout(700);
    });
    await step("26b-agent-manager-goal-tree", async () => {
      await page.getByTestId("agent-manager-layout-list").click({ timeout: 15_000 });
      await page.getByRole("group", { name: "Team board view" }).getByRole("button", { name: "Goal tree", exact: true }).click({ timeout: 15_000 });
      await page.waitForTimeout(500);
    });
    await step("26c-agent-manager-topology", async () => {
      await page.getByRole("group", { name: "Team board view" }).getByRole("button", { name: "Topology", exact: true }).click({ timeout: 15_000 });
      await page.waitForTimeout(500);
    });
    await step("26d-agent-manager-filter-needs", async () => {
      await page.getByRole("group", { name: "Team board view" }).getByRole("button", { name: "Cards", exact: true }).click({ timeout: 15_000 });
      await page.getByTestId("agent-manager-filter-needsYou").click({ timeout: 15_000 });
      await page.waitForTimeout(500);
    });
    await step("27-plugin-marketplace", async () => {
      await page.getByTestId("sidebar-destination-plugins").click({ timeout: 15_000 });
      await page.getByTestId("plugin-store-root").waitFor({ timeout: 15_000 });
      await page.waitForTimeout(800);
    });
    await step("27a-plugin-personal", async () => {
      await page.getByRole("button", { name: "Personal", exact: true }).click({ timeout: 15_000 });
      await page.waitForTimeout(500);
    });
    await step("27b-plugin-search", async () => {
      await page.getByRole("button", { name: "Public", exact: true }).click({ timeout: 15_000 });
      await page.getByTestId("plugin-store-search").fill("browser");
      await page.waitForTimeout(600);
    });
    await step("27c-plugin-add-menu", async () => {
      await page.getByRole("button", { name: "Public", exact: true }).click({ timeout: 15_000 });
      await page.getByTestId("plugin-store-search").fill("");
      await page.waitForTimeout(500);
      await page.getByTestId("plugin-store-create").click({ timeout: 15_000 });
      await page.waitForTimeout(400);
    });
    await closeMenu();
    await step("27d-plugin-detail", async () => {
      await page.getByTestId("plugin-store-installed-item").first().click({ timeout: 15_000 });
      await page.getByTestId("plugin-store-detail").waitFor({ timeout: 15_000 });
      await page.waitForTimeout(600);
    });

    await check("Deep-dive tour captured its surfaces", { captured, missed });
    assert(captured.length >= 100, `expected at least 55 surfaces, got ${captured.length}: ${missed.join("; ")}`);
  },
});
