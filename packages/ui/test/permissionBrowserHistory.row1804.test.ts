// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/permissionBrowserHistory.row1804.test.ts
// Row 1804: the prompt for BrowserMemorySearch asks for access to the built-in browser history.
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import { describePermissionRequest, formatPermissionTitle } from "../src/lib/permissionPresentation.js";

const format = (descriptor: { id: string }, values?: Record<string, string | number>) => {
  let text = (enUS as Record<string, string>)[descriptor.id] ?? descriptor.id;
  for (const [key, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${key}}`, String(value));
  return text;
};

test("the history search prompt asks for access and names what is searched", () => {
  const presentation = describePermissionRequest({ toolName: "BrowserMemorySearch", input: { query: "install guide", site: "docs.example.com" } });
  assert.equal(formatPermissionTitle(presentation, format), "Let Orvlet search your built-in browser history?");
  assert.deepEqual(
    presentation.targets.map((entry) => [entry.label.id, entry.value]),
    [
      ["permission.target.query", "install guide"],
      ["permission.target.site", "docs.example.com"],
    ],
  );
  assert.match(format(presentation.risk), /reads nothing from your browser history until you allow it/u);
  for (const id of ["permission.action.browserHistorySearch", "permission.title.browserHistorySearch", "permission.risk.browserHistorySearch"]) {
    assert.ok((enUS as Record<string, string>)[id], id);
  }
});

// Row 1771: the prompt for a reviewed click or typing step on an outside page.
test("the reviewed browser step prompt names the step and the site", () => {
  const presentation = describePermissionRequest({
    toolName: "BrowserWriteAction",
    input: { accountAction: { kind: "agent-write", origin: "https://shop.example.com", target: "", step: "click" } },
  });
  assert.equal(formatPermissionTitle(presentation, format), "Let Orvlet click on https://shop.example.com?");
  assert.equal(presentation.category, "browser");
  assert.match(format(presentation.risk), /re-checked by the safety reviewer in every permission mode/u);
  const download = describePermissionRequest({
    toolName: "BrowserAccountAction",
    input: { accountAction: { kind: "agent-download", origin: "https://files.example.com", target: "", step: "download a file" } },
  });
  assert.equal(formatPermissionTitle(download, format), "Let Orvlet download a file in the browser?");
});
