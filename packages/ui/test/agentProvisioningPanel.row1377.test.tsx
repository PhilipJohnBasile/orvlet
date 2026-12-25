// specs/agent-profiles.md "Agent provisioning manifest": the Settings panel drives the real
// subagents service on a disposable home.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentProvisioningPanel.row1377.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createSubagentsService } from "../../services/src/subagents/subagentsService.js";
import { AgentProvisioningPanel } from "../src/settings/AgentProvisioningPanel.js";

async function type(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}
async function settle(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 100; i += 1) {
    if (await done()) return;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  throw new Error("timed out waiting for the panel");
}
const click = (button: Element | null | undefined) => act(async () => (button as HTMLButtonElement).click());
const buttonByText = (text: string) =>
  [...testDom.window.document.querySelectorAll("button")].find((b) => b.textContent === text);

test("review shows the plan before anything is written; apply writes; revoke removes", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-prov-ui-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const service = createSubagentsService({ homeDir: home, isDesktopRuntime: true });
  const agentsDir = join(home, ".orvlet", "agents");
  const manifest = JSON.stringify({
    format: "orvlet.agent-provisioning",
    version: 1,
    organization: { name: "Acme IT" },
    agents: [
      {
        name: "finance-analyst",
        description: "Finance helper",
        systemPrompt: "Help with finance.",
        credentialReferences: [{ provider: "acme-gateway" }],
      },
    ],
  });
  let changed = 0;
  const root = createRoot(testDom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(<AgentProvisioningPanel service={service} onChanged={() => void (changed += 1)} />));
    const doc = testDom.window.document;
    await type(doc.querySelector<HTMLTextAreaElement>("textarea[aria-label='Provisioning manifest to import']")!, manifest);
    await click(buttonByText("Review import"));
    await settle(() => Boolean(doc.querySelector("[data-testid=agent-provisioning-plan]")));
    const planText = doc.querySelector("[data-testid=agent-provisioning-plan]")?.textContent ?? "";
    assert.match(planText, /Acme IT/);
    assert.match(planText, /finance-analyst/);
    assert.match(planText, /Needs provider setup: acme-gateway\. Credentials are not imported\./);
    await assert.rejects(readdir(agentsDir), "reviewing writes nothing");

    await click(buttonByText("Import as inactive"));
    await settle(() => changed === 1);
    assert.deepEqual(await readdir(agentsDir), ["finance-analyst.md"]);
    assert.equal(changed, 1);

    await type(doc.querySelector<HTMLTextAreaElement>("textarea[aria-label='Provisioning manifest to import']")!, manifest);
    await click(buttonByText("Revoke imported agents"));
    await settle(() => changed === 2);
    assert.deepEqual(await readdir(agentsDir), []);
    assert.equal(changed, 2);

    await type(doc.querySelector<HTMLTextAreaElement>("textarea[aria-label='Provisioning manifest to import']")!, "{bad json");
    await click(buttonByText("Review import"));
    await settle(() => Boolean(doc.querySelector("[role=alert]")));
    assert.match(doc.querySelector("[role=alert]")?.textContent ?? "", /not valid JSON/);
  } finally {
    await act(async () => root.unmount());
  }
});
