import assert from "node:assert/strict";
import test from "node:test";
import { desktopMenuMessageIds } from "@orvlet/shared";
import { buildTextContextMenuTemplate } from "../src/main/desktopNativeMenuTemplates.js";
import {
  isAllowedExternalOpenUrl,
  resolveAppWindowNavigation,
  sanitizeProxyRequestHeaders,
} from "../src/main/desktopRendererSecurityPolicy.js";

test("copies ordinary headers, drops Fetch Metadata and canonicalizes the matching Origin", () => {
  const headers = Object.freeze({
    oRiGiN: "HTTPS://Example.com:443",
    "Sec-Fetch-Site": "same-origin",
    "sEc-FeTcH-mode": "navigate",
    Accept: "text/html",
  });
  assert.deepEqual(sanitizeProxyRequestHeaders(headers, "https://example.com"), {
    Origin: "https://example.com",
    Accept: "text/html",
  });
  assert.equal(headers.oRiGiN, "HTTPS://Example.com:443");
});

test("omits ambiguous, foreign, and invalid origins", () => {
  const target = "https://example.com";
  for (const Origin of [
    "null", "https://sub.example.com", "http://example.com", "https://example.com:444",
    "https://example.com/path", "https://user@example.com", "https://example.com, https://evil.test",
    [target], undefined,
  ]) {
    assert.deepEqual(sanitizeProxyRequestHeaders({ Origin }, target), {});
  }
  assert.deepEqual(sanitizeProxyRequestHeaders({ Origin: target, origin: target }, target), {});
  assert.deepEqual(sanitizeProxyRequestHeaders({ Origin: target }, "data:text/html,"), {});
});

test("isAllowedExternalOpenUrl accepts plain http/https/mailto and rejects embedded credentials", () => {
  assert.equal(isAllowedExternalOpenUrl("https://github.com/PhilipJohnBasile/orvlet"), true);
  assert.equal(isAllowedExternalOpenUrl("mailto:support@example.com"), true);
  assert.equal(isAllowedExternalOpenUrl("https://user:pass@github.com/PhilipJohnBasile/orvlet"), false);
  assert.equal(isAllowedExternalOpenUrl("https://token@github.com/PhilipJohnBasile/orvlet"), false);
  assert.equal(isAllowedExternalOpenUrl("file:///etc/passwd"), false);
});

test("resolveAppWindowNavigation and context menus reject credentialed external URLs", () => {
  const appUrl = "file:///Applications/Orvlet.app/Contents/Resources/app/out/renderer/index.html";
  assert.equal(resolveAppWindowNavigation(appUrl, "https://github.com/PhilipJohnBasile/orvlet"), "open-external");
  assert.equal(resolveAppWindowNavigation(appUrl, "https://user:pass@github.com/PhilipJohnBasile/orvlet"), "deny");
  assert.equal(resolveAppWindowNavigation(appUrl, "https://token@github.com/PhilipJohnBasile/orvlet"), "deny");

  const noop = () => {};
  const editFlags = {
    canUndo: false, canRedo: false, canCut: false, canCopy: false, canPaste: false,
    canDelete: false, canSelectAll: false, canEditRichly: false,
  };
  const actions = {
    replaceMisspelling: noop, learnSpelling: noop, lookUp: noop,
    openLink: noop, copyLink: noop, copyImage: noop, saveImage: noop,
  };
  const cleanMenu = buildTextContextMenuTemplate(
    {
      isEditable: false, selectionText: "", misspelledWord: "", dictionarySuggestions: [],
      linkURL: "https://github.com/PhilipJohnBasile/orvlet", mediaType: "none", srcURL: "",
      hasImageContents: false, editFlags,
    },
    { label: (id) => id, actions, platform: "darwin" },
  );
  assert.ok(cleanMenu.some((item) => item.label === desktopMenuMessageIds.contextOpenLink));

  const credMenu = buildTextContextMenuTemplate(
    {
      isEditable: false, selectionText: "", misspelledWord: "", dictionarySuggestions: [],
      linkURL: "https://user:pass@github.com/PhilipJohnBasile/orvlet", mediaType: "none", srcURL: "",
      hasImageContents: false, editFlags,
    },
    { label: (id) => id, actions, platform: "darwin" },
  );
  assert.equal(credMenu.some((item) => item.label === desktopMenuMessageIds.contextOpenLink), false);
  assert.ok(credMenu.some((item) => item.label === desktopMenuMessageIds.contextCopyLink));
});
