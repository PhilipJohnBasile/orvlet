// Row 3028/3055 registry additions: popup adoption, handle lookups for the page bridge, page-info
// notes, and the close hook (which revokes download offers while the controller is still known).
import assert from "node:assert/strict";
import test from "node:test";
import { EnvironmentBrowserTabs, type TabDriver } from "../src/environment-browser-tabs.ts";

function fakeDriver(): TabDriver & { closed: string[] } {
  let n = 0;
  const closed: string[] = [];
  return {
    closed,
    async open(url) {
      return { handle: `h${++n}`, title: "T", url };
    },
    async navigate(_handle, url) {
      return { title: "T2", url };
    },
    async evaluate() {
      return null;
    },
    async screenshot() {
      return new Uint8Array([0x89]);
    },
    async type() {},
    async click() {},
    async close(handle) {
      closed.push(handle);
    },
  };
}

test("adopt, handle lookups, page info and the close hook", async () => {
  const driver = fakeDriver();
  const closedTabs: string[] = [];
  const tabs = new EnvironmentBrowserTabs(driver, {
    onTabClosed: (tabId) => {
      // The hook runs while the tab and its controller are still known.
      assert.equal(tabs.controllerOf(tabId), "phone");
      closedTabs.push(tabId);
    },
  });
  const opened = await tabs.open("http://localhost:9/", "agent");
  assert.ok("id" in opened);
  const tabId = opened.id;
  assert.equal(tabs.handleOf(tabId), "h1");
  assert.equal(tabs.tabIdForHandle("h1"), tabId);
  assert.equal(tabs.controllerForHandle("h1"), null);

  const popup = tabs.adopt("h9", { title: "", url: "" }, "user");
  assert.equal(tabs.tabIdForHandle("h9"), popup.id);
  assert.equal(tabs.adopt("h9", { title: "x", url: "y" }, "user").id, popup.id, "adopting twice keeps one tab");
  tabs.notePageInfo("h9", { title: "Popup", url: "http://localhost:9/pop" });
  assert.equal(tabs.list().find((tab) => tab.id === popup.id)?.title, "Popup");
  tabs.notePageInfo("h9", { title: "", url: "about:blank" });
  assert.equal(tabs.list().find((tab) => tab.id === popup.id)?.url, "http://localhost:9/pop", "blank info does not erase");

  tabs.connect("phone", { readOnly: false });
  assert.deepEqual(tabs.takeControl("phone", tabId), { ok: true });
  assert.equal(tabs.controllerForHandle("h1"), "phone");
  await tabs.close(tabId);
  assert.deepEqual(closedTabs, [tabId]);
  assert.deepEqual(driver.closed, ["h1"]);
  assert.equal(tabs.list().length, 1, "the popup tab stays");
});
