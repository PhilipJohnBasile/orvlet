import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("Main, Local Host and scheduler startup have no ambient dotenv loader", async () => {
  for (const name of ["index", "desktopRuntimeEnv", "desktopHostProcess", "desktopCronScheduler"]) {
    const source = await readFile(new URL(`../packages/desktop/src/main/${name}.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /loadHostProcessEnvFromLocalFiles|hostProcessLocalEnv|parseDotenv|dotenv\/config|loadEnvFile\(/u, name);
  }
});
