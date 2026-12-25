// Which release feed the desktop app trusts (specs/manual-in-app-updates.md, "Which feed"). A test
// build may embed a loopback test feed at bundle time for packaged-app acceptance; every other
// build has `null` here and uses the official feed (plus the environment overrides when unpackaged).
import {
  acceptTestBuildReleaseFeed,
  resolveReleaseFeedConfig,
  type ReleaseFeedConfigResult,
} from "@orvlet/shared/release-feed";

/** Set by tsup from ORVLET_TEST_BUILD_RELEASE_FEED_URL/_KEY; `null` in every normal build. */
declare const __ORVLET_TEST_RELEASE_FEED__: unknown;

export function embeddedTestBuildReleaseFeed(): unknown {
  return typeof __ORVLET_TEST_RELEASE_FEED__ === "undefined" ? null : __ORVLET_TEST_RELEASE_FEED__;
}

export function resolveDesktopReleaseFeedConfig(input: {
  isPackaged: boolean;
  env: Readonly<Record<string, string | undefined>>;
  embedded?: unknown;
}): ReleaseFeedConfigResult {
  const testFeed = acceptTestBuildReleaseFeed(input.embedded === undefined ? embeddedTestBuildReleaseFeed() : input.embedded);
  if (testFeed) return { ok: true, config: testFeed };
  return resolveReleaseFeedConfig(input.env, undefined, !input.isPackaged);
}
