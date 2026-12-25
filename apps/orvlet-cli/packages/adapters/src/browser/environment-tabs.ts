// The host-side core moved to the shared package so the desktop remote-control listener can own it too
// (specs/environment-browser-tabs.md, row 3028).
export {
  EnvironmentBrowserTabs,
  type EnvironmentTab,
  type TabDriver,
  type TabRefusal,
} from "@orvlet/shared/environment-browser-tabs";
