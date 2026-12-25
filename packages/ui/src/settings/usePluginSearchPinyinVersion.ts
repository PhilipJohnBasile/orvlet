import { useSyncExternalStore } from "react";
import { getPluginSearchPinyinVersion, subscribePluginSearchPinyin } from "@/settings/pluginSearch.js";

/** Plugin search results that may match by pinyin re-run when pinyin matching becomes available. */
export function usePluginSearchPinyinVersion(): number {
  return useSyncExternalStore(subscribePluginSearchPinyin, getPluginSearchPinyinVersion, getPluginSearchPinyinVersion);
}
