import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { LocalTranscriptionModels } from "../src/settings/LocalTranscriptionModels.js";

test("settings setup/filter/download/select/retry/cancel never capture or request permission; preserves transcript", async () => {
  let capture = 0,
    permissions = 0,
    network = 0,
    downloads = 0,
    selects = 0,
    failSelect = true;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    network++;
    throw new Error("Unexpected network request");
  };
  const platform = {
    startVoiceDictation: async () => {
      capture++;
      throw new Error("Unexpected capture");
    },
    requestVoicePermission: async () => {
      permissions++;
      throw new Error("Unexpected permission request");
    },
    localTranscription: {
      ownerKey: "synthetic-window-connection-1",
      catalog: async () => ({
        selectedModelId: "previous",
        recordedTestTranscript: "Retained recording",
        models: [
          {
            id: "fixture",
            name: "Synthetic German model",
            backend: "synthetic",
            compatible: true,
            source: "User-selected fixture",
            license: "Fixture only",
            languages: ["de-DE"],
            installed: downloads > 0,
            accuracy: [
              {
                language: "de-DE",
                value: 0.1,
                source: "Synthetic corpus",
                conditions: "Fixture only",
                measuredAt: "2026-11-06T00:00:00Z",
                provenance: "external",
              },
            ],
          },
        ],
      }),
      speechPreferences: async () => ["de-DE"],
      verify: async () => true,
      download: async () => {
        downloads++;
      },
      select: async () => {
        selects++;
        if (failSelect) throw new Error("Synthetic selection failure");
      },
    },
  } as unknown as IPlatformService;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const click = async (text: string) => {
    const button = [...host.querySelectorAll("button")].find((entry) => entry.textContent === text);
    assert.ok(button, `Missing button: ${text}`);
    await act(async () => {
      button.click();
    });
  };
  const input = async (label: string, value: string) => {
    const element = host.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
        element,
        value,
      );
      element.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  };
  try {
    await act(async () => {
      root.render(
        createElement(PlatformProvider, {
          platform,
          children: createElement(LocalTranscriptionModels, { language: "system" }),
        }),
      );
    });
    await click("Set up local transcription");
    assert.match(host.textContent!, /Spoken language: de-DE/);
    assert.match(host.textContent!, /External benchmark/);
    await input("Search transcription models", "missing");
    assert.match(host.textContent!, /No verified compatible models match/);
    assert.match(host.textContent!, /Selected model: previous/);
    assert.match(host.textContent!, /Retained recording/);
    await input("Required speech languages", "de, fr");
    assert.equal(
      (host.querySelector('input[aria-label="Required speech languages"]') as HTMLInputElement)
        .value,
      "de, fr",
    );
    await input("Search transcription models", "");
    await input("Required speech languages", "de");
    await click("Download approved model");
    assert.equal(downloads, 1);
    await click("Verify and select");
    assert.match(host.textContent!, /installed, but selection failed/);
    failSelect = false;
    await click("Retry selection");
    assert.match(host.textContent!, /Local model selected/);
    assert.match(host.textContent!, /Retained recording/);
    assert.equal(downloads, 1);
    assert.equal(selects, 2);
    await click("Cancel");
    assert.equal(host.querySelector('section[aria-label="Local transcription models"]'), null);
    await click("Set up local transcription");
    assert.equal(downloads, 1);
    await act(async () => {
      root.render(
        createElement(PlatformProvider, {
          platform,
          children: createElement(LocalTranscriptionModels, { language: "fr" }),
        }),
      );
    });
    assert.equal(host.querySelector('section[aria-label="Local transcription models"]'), null);
    assert.equal(capture, 0);
    assert.equal(permissions, 0);
    assert.equal(network, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

for (const replacement of ["cancel", "owner"] as const) {
  for (const late of ["success", "failure"] as const) {
    test(`rendered ${replacement} closes pending setup and fences late catalog ${late}`, async () => {
      let resolve!: (value: unknown) => void;
      let reject!: (error: Error) => void;
      let signal!: AbortSignal;
      const port = {
        ownerKey: "original-owner",
        speechPreferences: async () => ["de-DE"],
        catalog: async (abort: AbortSignal) => {
          signal = abort;
          return new Promise((done, fail) => { resolve = done; reject = fail; });
        },
        verify: async () => { throw new Error("Unexpected verification"); },
        download: async () => { throw new Error("Unexpected download"); },
        select: async () => { throw new Error("Unexpected selection"); },
      };
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      const render = async (ownerKey: string) => {
        await act(async () => root.render(createElement(PlatformProvider, {
          platform: { localTranscription: { ...port, ownerKey } } as unknown as IPlatformService,
          children: createElement(LocalTranscriptionModels, { language: "system" }),
        })));
      };
      try {
        await render("original-owner");
        await act(async () => {
          (host.querySelector("button") as HTMLButtonElement).click();
        });
        assert.match(host.textContent!, /Reading local catalog/);
        if (replacement === "owner") await render("replacement-owner");
        else await act(async () => {
          [...host.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!.click();
        });
        assert.equal(signal.aborted, true);
        assert.equal(host.querySelector("section"), null);
        await act(async () => {
          if (late === "success") resolve({ models: [] });
          else reject(new Error("Late catalog failure"));
        });
        assert.equal(host.querySelector("section"), null);
        assert.equal(host.textContent, "Set up local transcription");
      } finally {
        await act(async () => root.unmount());
        host.remove();
      }
    });
  }
}
