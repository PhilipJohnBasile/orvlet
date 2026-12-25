// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/importSyncBanner.test.ts
// specs/imported-agent-chat-sync-v153-row-1395.md: when Cursor sync stops, the desktop says so, keeps
// the task and offers no overwrite.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ImportSyncBanner } from "../src/v4/ImportSyncBanner.js";

test("the banner names the stop reason and that the saved task was kept", () => {
  const html = renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(ImportSyncBanner, {
        importSync: { source: "cursor", message: "Earlier Cursor history changed.", at: 1 },
      }),
    ),
  );
  assert.match(html, /data-testid="import-sync-banner"/u);
  assert.match(html, /Cursor sync stopped:/u);
  assert.match(html, /Earlier Cursor history changed\./u);
  assert.match(html, /The saved task was kept/u);
  assert.doesNotMatch(html, /<button/u, "no overwrite or other action");
});
