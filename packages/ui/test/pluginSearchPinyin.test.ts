// Plugin search loads pinyin-pro on demand (specs/desktop-build-contract.md, renderer eager set).
import assert from "node:assert/strict";
import test from "node:test";
import {
  getPluginSearchPinyinVersion,
  pluginSearchMatches,
  subscribePluginSearchPinyin,
  whenPluginSearchPinyinSettled,
} from "../src/settings/pluginSearch.js";

test("plain text matches without loading pinyin", () => {
  assert.equal(pluginSearchMatches("git", ["GitHub tools"], ["GitHub"]), true);
  assert.equal(pluginSearchMatches("zzz", ["GitHub tools"], ["GitHub"]), false);
  assert.equal(pluginSearchMatches("feishu", ["Docs"], ["Docs"]), false);
  assert.equal(getPluginSearchPinyinVersion(), 0, "no Han name, so pinyin never started loading");
});

test("a Latin query matches a Han name once pinyin has loaded, and listeners hear about it", async () => {
  let notified = 0;
  const unsubscribe = subscribePluginSearchPinyin(() => {
    notified += 1;
  });
  try {
    assert.equal(pluginSearchMatches("feishu", [], ["飞书"]), false, "first search starts the load");
    await whenPluginSearchPinyinSettled();
    assert.equal(notified, 1);
    assert.equal(getPluginSearchPinyinVersion(), 1);
    assert.equal(pluginSearchMatches("feishu", [], ["飞书"]), true, "full pinyin");
    assert.equal(pluginSearchMatches("fs", [], ["飞书"]), true, "initials");
    assert.equal(pluginSearchMatches("dingding", [], ["飞书"]), false);
  } finally {
    unsubscribe();
  }
});
