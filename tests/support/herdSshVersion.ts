// Import first (before anything that loads @orvlet/shared): the remote asset release is keyed by the
// app version, which the desktop build defines and @orvlet/shared reads once at load.
const releaseDir = process.env.ORVLET_TEST_REMOTE_RELEASE?.trim() ?? "";
if (releaseDir) {
  (globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = releaseDir.split("/").filter(Boolean).at(-1);
}
export {};
