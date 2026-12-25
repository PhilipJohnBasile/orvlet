import { TEST_ACCELERATION_CATALOG as ACCELERATION_COMPONENT_CATALOG } from "../../../tests/fixtures/acceleration-component-catalog-fixture.js";
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import {
  evaluateAccelerationCompatibility,
  type AccelerationComponentBuild,
  type AccelerationComponentStatus,
  type AccelerationComponentsStatus,
} from "@orvlet/shared/acceleration-components";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { AccelerationComponentsGroup } from "../src/settings/local-models/AccelerationComponentsGroup.js";
import { useAccelerationComponents } from "../src/settings/local-models/useAccelerationComponents.js";

after(() => testDom.window.close());
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

async function flush(fn?: () => void) {
  await act(async () => {
    fn?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function Harness() {
  const controller = useAccelerationComponents();
  return <AccelerationComponentsGroup controller={controller} />;
}

test("AccelerationComponentsGroup renders all 5 families with zero native <select> and completes consent -> install -> update -> select -> rollback -> verify -> remove", async () => {
  const installedModels = [
    { id: "mlx-community/Qwen3-8B-4bit", name: "Qwen3 8B", format: "mlx", kind: "chat", mtp: true },
    { id: "google/gemma-4-27b-it-mlx", name: "Gemma 4", format: "mlx", kind: "chat", mtp: false },
  ];

  let status: AccelerationComponentsStatus = {
    updatedAt: "2026-11-20T00:00:00.000Z",
    components: ACCELERATION_COMPONENT_CATALOG.map((entry): AccelerationComponentStatus => ({
      id: entry.id,
      name: entry.name,
      familyLabel: entry.familyLabel,
      description: entry.description,
      storage: entry.storage,
      selectionField: entry.selectionField,
      sourceUrl: entry.sourceUrl,
      channel: "stable",
      companionTerms: entry.companionTerms,
      selectionAvailable: true,
      consentAccepted: !entry.companionTerms.requiresConsent,
      releases: entry.releases,
      selected: false,
      compatibility: evaluateAccelerationCompatibility(entry, {
        platform: "darwin",
        arch: "arm64",
        installedModels,
        loadedModelId: "mlx-community/Qwen3-8B-4bit",
      }),
      health: {
        componentId: entry.id,
        state: entry.storage === "standalone" ? "not-installed" : "built-in",
        checkedAt: "2026-11-20T00:00:00.000Z",
        detail: entry.storage === "standalone" ? `${entry.name} is not installed.` : "Built into Orvlet Engine.",
      },
    })),
  };

  const calls: string[] = [];
  const listeners = new Set<(next: AccelerationComponentsStatus) => void>();
  const publish = (next: AccelerationComponentsStatus) => {
    status = next;
    for (const listener of listeners) listener(structuredClone(status));
    return structuredClone(status);
  };
  const updateOne = (
    id: string,
    fn: (entry: AccelerationComponentStatus) => AccelerationComponentStatus,
  ) =>
    publish({
      ...status,
      components: status.components.map((entry) => (entry.id === id ? fn(entry) : entry)),
    });

  const api: NonNullable<IPlatformService["accelerationComponents"]> = {
    getStatus: async () => structuredClone(status),
    recordConsent: async (req) => {
      calls.push(`consent:${req.componentId}:${req.accepted}`);
      return updateOne(req.componentId, (c) => ({
        ...c,
        selectionAvailable: true,
      consentAccepted: req.accepted,
        ...(req.accepted ? { consentAcceptedAt: "2026-11-20T00:05:00.000Z" } : {}),
      }));
    },
    setChannel: async (req) => {
      calls.push(`channel:${req.componentId}:${req.channel}`);
      return updateOne(req.componentId, (c) => ({ ...c, channel: req.channel }));
    },
    preview: async (req) => {
      const comp = status.components.find((c) => c.id === req.componentId)!;
      const targetRelease = comp.current ? comp.releases[1]! : comp.releases[0]!;
      return {
        componentId: comp.id,
        name: comp.name,
        kind: comp.current ? "update" : "install",
        channel: comp.channel,
        release: targetRelease,
        sourceUrl: comp.sourceUrl,
        installPath: `/tmp/accel/${comp.id}/${targetRelease.revision}`,
        diskEstimateBytes: targetRelease.sizeBytes,
        companionTerms: comp.companionTerms,
        selectionAvailable: true,
      consentAccepted: comp.consentAccepted,
        blockers: comp.consentAccepted ? [] : ["Accept separate companion terms before installing."],
        notes: ["Verifies SHA-256 before committing."],
      };
    },
    install: async (req) => {
      calls.push(`install:${req.componentId}`);
      return updateOne(req.componentId, (c) => {
        const rel = c.current ? c.releases[1]! : c.releases[0]!;
        const build: AccelerationComponentBuild = {
          version: rel.version,
          tag: rel.tag,
          revision: rel.revision,
          channel: c.channel,
          installPath: `/tmp/accel/${c.id}/${rel.revision}`,
          manifestPath: `/tmp/accel/${c.id}/${rel.revision}/${rel.manifestFileName}`,
          artifactUrl: rel.artifactUrl,
          artifactSha256: rel.artifactSha256,
          sizeBytes: rel.sizeBytes,
          installedAt: "2026-11-20T00:10:00.000Z",
          termsAcceptanceKey: c.companionTerms.acceptanceKey,
        };
        const nextUpdate = !c.current ? c.releases[1] : undefined;
        return {
          ...c,
          current: build,
          ...(c.current ? { previous: c.current } : {}),
          ...(nextUpdate ? { updateAvailable: nextUpdate } : { updateAvailable: undefined }),
          health: {
            componentId: c.id,
            state: "healthy",
            checkedAt: "2026-11-20T00:10:00.000Z",
            revision: build.revision,
            sha256Verified: true,
            detail: `Installed ${build.version} with verified SHA-256.`,
          },
        };
      });
    },
    select: async (req) => {
      calls.push(`select:${req.componentId}:${req.selected}`);
      return updateOne(req.componentId, (c) => ({ ...c, selected: req.selected }));
    },
    rollback: async (req) => {
      calls.push(`rollback:${req.componentId}`);
      return updateOne(req.componentId, (c) => ({
        ...c,
        current: c.previous!,
        previous: c.current!,
        updateAvailable: c.releases[1],
      }));
    },
    remove: async (req) => {
      calls.push(`remove:${req.componentId}`);
      return updateOne(req.componentId, (c) => {
        const { current: _c, previous: _p, updateAvailable: _u, ...rest } = c;
        return {
          ...rest,
          selected: false,
          health: {
            componentId: c.id,
            state: "not-installed",
            checkedAt: "2026-11-20T00:20:00.000Z",
            detail: `${c.name} is not installed.`,
          },
        };
      });
    },
    inspectHealth: async (req) => {
      calls.push(`health:${req.componentId}`);
      return {
        componentId: req.componentId,
        state: "healthy",
        checkedAt: "2026-11-20T00:15:00.000Z",
        sha256Verified: true,
        detail: "Verified SHA-256 intact.",
      };
    },
    onStatusChanged: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(
      <PlatformProvider platform={{ accelerationComponents: api } as unknown as IPlatformService}>
        <Harness />
      </PlatformProvider>,
    );
  });
  await flush();

  const byTestId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = testDom.window.document.querySelector<T>(`[data-testid="${id}"]`);
    assert.ok(el, `missing data-testid=${id}`);
    return el;
  };

  try {
    // DESIGN.md: zero native <select>.
    assert.equal(container.querySelectorAll("select").length, 0);

    // All 5 required acceleration families appear with compatibility badges.
    for (const id of ["dflash2", "native-mtp", "gemma4-assistant", "dspark", "hybrid-ane-gpu"]) {
      assert.ok(byTestId(`acceleration-component-${id}`));
      assert.ok(byTestId(`acceleration-compat-${id}`));
    }
    assert.match(byTestId("acceleration-consent-badge-dflash2").textContent ?? "", /Consent required/u);

    // Open Install preview for DFlash 2 -> Confirm button disabled until separate companion terms accepted.
    await flush(() => byTestId<HTMLButtonElement>("acceleration-install-dflash2").click());
    await flush();
    assert.equal(byTestId<HTMLButtonElement>("acceleration-preview-confirm").disabled, true);
    await flush(() => byTestId<HTMLButtonElement>("acceleration-accept-terms-checkbox").click());
    await flush();
    assert.ok(calls.includes("consent:dflash2:true"));
    assert.equal(byTestId<HTMLButtonElement>("acceleration-preview-confirm").disabled, false);

    // Confirm install v1.
    await flush(() => byTestId<HTMLButtonElement>("acceleration-preview-confirm").click());
    await flush();
    assert.ok(calls.includes("install:dflash2"));
    assert.match(byTestId("acceleration-consent-badge-dflash2").textContent ?? "", /Terms accepted/u);
    assert.match(byTestId("acceleration-status-dflash2").textContent ?? "", /Installed 2\.0\.0/u);

    // Update v1 -> v2.
    await flush(() => byTestId<HTMLButtonElement>("acceleration-update-dflash2").click());
    await flush();
    await flush(() => byTestId<HTMLButtonElement>("acceleration-preview-confirm").click());
    await flush();
    assert.match(byTestId("acceleration-status-dflash2").textContent ?? "", /Installed 2\.1\.0/u);
    assert.match(byTestId("acceleration-status-dflash2").textContent ?? "", /previous 2\.0\.0 kept/u);

    // Select component via Switch.
    await flush(() => byTestId<HTMLButtonElement>("acceleration-select-dflash2").click());
    await flush();
    assert.ok(calls.includes("select:dflash2:true"));

    // Verify health.
    await flush(() => byTestId<HTMLButtonElement>("acceleration-health-dflash2").click());
    await flush();
    assert.ok(calls.includes("health:dflash2"));

    // Roll back to v1.
    await flush(() => byTestId<HTMLButtonElement>("acceleration-rollback-dflash2").click());
    await flush();
    assert.ok(calls.includes("rollback:dflash2"));
    assert.match(byTestId("acceleration-status-dflash2").textContent ?? "", /Installed 2\.0\.0/u);

    // Remove via confirmation dialog.
    await flush(() => byTestId<HTMLButtonElement>("acceleration-remove-dflash2").click());
    await flush();
    await flush(() => byTestId<HTMLButtonElement>("acceleration-remove-confirm").click());
    await flush();
    assert.ok(calls.includes("remove:dflash2"));
    assert.match(byTestId("acceleration-status-dflash2").textContent ?? "", /not installed/u);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
