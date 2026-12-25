// User-initiated page sharing (specs/browser-extension-page-share.md). Has no debugger access.
// It reads page data only for a context-menu click or a desktop request the user triggered.
(function (root) {
  const TEXT_LIMIT = 100000;
  const TAB_LIMIT = 200;
  const PERMISSION_HELP = "Open the Orvlet extension popup and choose Allow tab mentions first.";
  const UNREADABLE = "This page cannot be read.";

  function clip(value, max) {
    return typeof value === "string" ? value.slice(0, max) : "";
  }

  function isWebUrl(url) {
    return typeof url === "string" && /^https?:\/\//i.test(url);
  }

  function pageOf(tab, text) {
    const page = { title: clip(tab.title, 300), url: clip(tab.url, 2048) };
    if (typeof text === "string") {
      page.text = text.slice(0, TEXT_LIMIT);
      if (text.length > TEXT_LIMIT) page.truncated = true;
    }
    return page;
  }

  function createPageShare(chromeApi, post) {
    const granted = (permissions) =>
      new Promise((resolve) => chromeApi.permissions.contains(permissions, (ok) => resolve(ok === true)));

    async function listTabs() {
      if (!(await granted({ permissions: ["tabs"] }))) throw new Error(PERMISSION_HELP);
      const tabs = await chromeApi.tabs.query({});
      return tabs
        .filter((tab) => typeof tab.id === "number" && isWebUrl(tab.url))
        .slice(0, TAB_LIMIT)
        .map((tab) => ({ tabId: tab.id, title: clip(tab.title, 300), url: clip(tab.url, 2048) }));
    }

    async function tabText(tabId) {
      if (!(await granted({ permissions: ["tabs", "scripting"], origins: ["<all_urls>"] }))) {
        throw new Error(PERMISSION_HELP);
      }
      let tab;
      try {
        tab = await chromeApi.tabs.get(tabId);
      } catch {
        throw new Error("That tab is no longer open.");
      }
      if (!isWebUrl(tab.url)) throw new Error(UNREADABLE);
      try {
        const results = await chromeApi.scripting.executeScript({
          target: { tabId },
          func: () => (document.body ? document.body.innerText : ""),
        });
        const text = results && results[0] && results[0].result;
        return pageOf(tab, typeof text === "string" ? text : "");
      } catch {
        throw new Error(UNREADABLE);
      }
    }

    async function handleRequest(message) {
      try {
        if (message.op === "listTabs") {
          post({ type: "pageResponse", id: message.id, tabs: await listTabs() });
        } else if (message.op === "tabText" && Number.isInteger(message.tabId)) {
          post({ type: "pageResponse", id: message.id, page: await tabText(message.tabId) });
        } else {
          post({ type: "pageResponse", id: message.id, error: "The page request is invalid." });
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        post({ type: "pageResponse", id: message.id, error: text.slice(0, 1024) });
      }
    }

    function install() {
      chromeApi.runtime.onInstalled.addListener(() => {
        chromeApi.contextMenus.removeAll(() => {
          chromeApi.contextMenus.create({
            id: "orvlet-selection", title: "Send selection to Orvlet", contexts: ["selection"],
          });
          chromeApi.contextMenus.create({
            id: "orvlet-ask", title: "Ask Orvlet about this page", contexts: ["page", "selection"],
          });
        });
      });
      chromeApi.contextMenus.onClicked.addListener((info, tab) => {
        if (!tab || !isWebUrl(tab.url)) return;
        const selection = typeof info.selectionText === "string" ? info.selectionText : "";
        if (info.menuItemId === "orvlet-selection" && selection) {
          post({ type: "pageShare", kind: "selection", page: pageOf(tab, selection) });
        } else if (info.menuItemId === "orvlet-ask") {
          post({ type: "pageShare", kind: "ask", page: pageOf(tab, selection || undefined) });
        }
      });
    }

    return { handleRequest, install, listTabs, tabText };
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { createPageShare };
  else root.createPageShare = createPageShare;
})(globalThis);
