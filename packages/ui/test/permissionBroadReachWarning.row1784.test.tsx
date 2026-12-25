// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/permissionBroadReachWarning.row1784.test.tsx
// Row 1784: the real permission panel shows an extra warning for Finder, a terminal or System Settings
// and none for an ordinary app; the Allow-for-30-minutes option of a phone-started task (row 1936)
// is shown with its own label.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { OrvletPermissionRequest } from "@orvlet/shared";
import { PermissionDialog } from "../src/PermissionDialog.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

function panelFor(app: string, options: OrvletPermissionRequest["options"]) {
  const request: OrvletPermissionRequest = {
    type: "permission_request",
    taskId: "t",
    traceId: "trace" as OrvletPermissionRequest["traceId"],
    requestId: `r-${app}`,
    kind: "execute",
    title: "computer_use_click",
    options,
    raw: { toolName: "computer_use_click", rawInput: { app, x: 1, y: 1 } },
  };
  const html = renderToStaticMarkup(
    <OrvletIntlProvider>
      <PermissionDialog request={request} workspacePath="/tmp/project" onRespond={() => undefined} />
    </OrvletIntlProvider>,
  );
  return new JSDOM(html);
}

const ONCE = { optionId: "once", kind: "allow_once", name: "Allow once" } as const;
const DENY = { optionId: "deny", kind: "reject_once", name: "Deny" } as const;

test("the panel warns for Finder, Terminal and System Settings, not for TextEdit", () => {
  for (const app of ["Finder", "Terminal", "System Settings"]) {
    const dom = panelFor(app, [ONCE, DENY]);
    try {
      const warning = dom.window.document.querySelector('[data-testid="permission-warning"]');
      assert.ok(warning, app);
      assert.equal(warning.textContent, `${app} reaches across this Mac: files, other apps, commands or settings. Allow it only if you want Orvlet to work there.`);
    } finally {
      dom.window.close();
    }
  }
  const plain = panelFor("TextEdit", [ONCE, DENY]);
  try {
    assert.equal(plain.window.document.querySelector('[data-testid="permission-warning"]'), null);
    assert.ok(plain.window.document.querySelector('[data-testid="permission-risk"]'));
  } finally {
    plain.window.close();
  }
});

test("a phone-started task's prompt shows Allow for 30 minutes and no project option", () => {
  const dom = panelFor("TextEdit", [
    ONCE,
    { optionId: "allowTimedApp", kind: "allow_always", name: "Allow TextEdit for 30 minutes" },
    DENY,
  ]);
  try {
    const labels = [...dom.window.document.querySelectorAll("[data-permission-option-kind]")].map((option) => option.textContent ?? "");
    assert.ok(labels.some((label) => label.includes("Allow TextEdit for 30 minutes")), JSON.stringify(labels));
    assert.ok(!labels.some((label) => /project/iu.test(label)));
  } finally {
    dom.window.close();
  }
});
