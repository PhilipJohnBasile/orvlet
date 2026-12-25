import assert from "node:assert/strict";
import test from "node:test";
import { assertSupportedRemoteEnvironment } from "../src/remote/remotePlatformSupport.js";

test("row 413: Windows remote hosts are rejected while POSIX hosts remain supported", () => {
  assert.throws(
    () => assertSupportedRemoteEnvironment({ platform: "win32", arch: "x64" }),
    /Remote workspaces need a POSIX host.*Windows remote hosts are not supported/u,
  );
  assert.doesNotThrow(() => assertSupportedRemoteEnvironment({ platform: "linux", arch: "x64" }));
  assert.doesNotThrow(() => assertSupportedRemoteEnvironment({ platform: "darwin", arch: "arm64" }));
});
