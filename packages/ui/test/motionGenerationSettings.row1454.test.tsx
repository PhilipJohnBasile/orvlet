// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/motionGenerationSettings.row1454.test.tsx
// Row 1454 (specs/motion-generation-row1454.md): Settings → Media → Create → Text to motion names
// which engine produced the motion, generates through the system service, and offers BVH and glTF
// saves of the returned text. Only the system service is a fake.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { testDom } from "./domGlobals.js";

const requests: Array<{ prompt: string; durationSeconds: number }> = [];
const systemService = {
  getMotionGenerationAvailability: async () => ({
    state: "ready" as const,
    canGenerate: true as const,
    modelName: "Placed Runtime",
    license: "User licence",
    generatedBy: "runtime" as const,
  }),
  generateMotionBvh: async (request: { prompt: string; durationSeconds: number }) => {
    requests.push(request);
    return { generatedBy: "runtime" as const, gltf: '{"asset":{"version":"2.0"}}', modelName: "Placed Runtime", license: "User licence", prompt: request.prompt, fps: 20, frameCount: 40, jointCount: 5, bvh: "HIERARCHY\n" };
  },
};
mock.module(new URL("../src/hooks/useWorkspaceServices.tsx", import.meta.url), {
  namedExports: { useOptionalBaseWorkspaceServices: () => ({ systemService }), useWorkspaceServices: () => ({ systemService }) },
});
const { MotionGenerationSettingsGroup } = await import("../src/settings/MotionGenerationSettingsGroup.js");

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the runtime engine is named, generation goes through the service and both formats can be saved", async () => {
  const document = testDom.window.document;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const saved: string[] = [];
  const created: Blob[] = [];
  const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL, click: testDom.window.HTMLAnchorElement.prototype.click };
  URL.createObjectURL = (blob: Blob) => {
    created.push(blob);
    return `blob:${created.length}`;
  };
  URL.revokeObjectURL = () => {};
  testDom.window.HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) {
    saved.push(this.download);
  };
  try {
    await act(async () => root.render(<MotionGenerationSettingsGroup />));
    await act(async () => pause());
    assert.match(container.textContent ?? "", /Runs the model's own program from its folder/u);
    const prompt = container.querySelector<HTMLInputElement>('input[aria-label="Motion prompt"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(prompt, "a person walking");
      prompt.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    const button = (label: string) => [...container.querySelectorAll("button")].find((entry) => entry.textContent === label)!;
    await act(async () => button("Generate BVH").click());
    await act(async () => pause());
    assert.deepEqual(requests, [{ prompt: "a person walking", durationSeconds: 2 }]);
    assert.match(container.textContent ?? "", /5 joints, 40 frames at 20 fps/u);
    await act(async () => button("Save BVH").click());
    await act(async () => button("Save glTF").click());
    assert.deepEqual(saved, ["motion.bvh", "motion.gltf"]);
    assert.equal(await created[1]!.text(), '{"asset":{"version":"2.0"}}');
  } finally {
    URL.createObjectURL = original.create;
    URL.revokeObjectURL = original.revoke;
    testDom.window.HTMLAnchorElement.prototype.click = original.click;
    await act(async () => root.unmount());
    container.remove();
  }
});
