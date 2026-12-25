// Row 1664, the cloud gate in the real app (specs/prompt-suggestions.md, `nextPromptCloud`): the built
// desktop app in a disposable HOME (--use-mock-keychain, voice off) with a task provider whose base URL
// is this Mac's LAN address (not loopback, so isLocalModelProvider counts it as cloud) while
// the traffic still stays on this Mac (a scripted model bound to 127.0.0.1). With the next-prompt
// suggestion on and the cloud opt-in at its default (off), a finished turn makes no suggestion request
// and shows nothing; after Settings → Agent behavior turns the cloud opt-in on, the next finished turn
// makes exactly one suggestion request and shows the ghost text (the positive control).
// Run: lane.sh app <who> -- pnpm exec tsx tests/next-prompt-cloud-gate.row1664.electron.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createNetServer, connect } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const outArg = process.argv.indexOf("--out");
const output = outArg > 0 ? process.argv[outArg + 1] : "/tmp/orvlet-next-prompt-cloud";
await mkdir(output, { recursive: true });
const report = { row: 1664, scope: "built desktop app, disposable HOME, scripted model on 127.0.0.1 reached through this Mac's LAN address (a non-loopback base URL; the forwarder refuses other machines)", checks: [], observations: {}, errors: [] };
const check = (name, detail) => {
  report.checks.push(detail === undefined ? { name } : { name, detail });
  console.log(`ok - ${name}`);
};

const isSuggestion = (text) => text.includes("likely next prompt");
const model = await startScriptedModel((text, _body, offersTools) => {
  if (isSuggestion(text)) return { text: "Run the tests next" };
  if (offersTools) return { text: text.includes("SECOND-TURN") ? "Second answer." : "First answer." };
  return { text: "Fixture title" };
});
// A non-loopback base URL that still stays on this Mac: this Mac's own LAN address, served by a TCP
// forwarder that accepts connections only from that same address (other machines are refused).
const lanAddress = Object.values(networkInterfaces()).flat().find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
assert.ok(lanAddress, "a non-loopback IPv4 address of this Mac");
const forwarder = createNetServer((socket) => {
  if (socket.remoteAddress?.replace(/^::ffff:/u, "") !== lanAddress) return socket.destroy();
  const upstream = connect(model.port, "127.0.0.1");
  socket.pipe(upstream).pipe(socket);
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});
await new Promise((resolve) => forwarder.listen(0, lanAddress, resolve));
const forwardPort = forwarder.address().port;
const suggestionRequests = () => model.requests.filter((entry) => !entry.offersTools && isSuggestion(entry.text)).length;

let desktop;
try {
  const fixture = await createAcpHome(forwardPort, undefined, { modelHost: lanAddress,modelProperties: { contextWindow: 200_000 } });
  const settingsPath = join(fixture.home, ".orvlet/v2/setting.json");
  await writeFile(
    settingsPath,
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      computerUseEnabled: false,
      browserUseChromeEnabled: false,
      voiceInputEnabled: false,
      voiceWakeWordEnabled: false,
      voiceModeGlobalShortcutEnabled: false,
      globalDictationShortcutEnabled: false,
      voiceScreenContextEnabled: false,
      companionPetEnabled: false,
      orvletEngineKeepRunning: false,
      // The next-prompt suggestion on; the cloud opt-in left at its default.
      promptSuggestions: { nextPrompt: true },
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  // A non-local base URL needs a credential: a generated fixture-only key in the legacy `apiKey` field
  // (accepted as legacy data; the scripted model ignores it). It is not a real key for any service.
  const providerPath = join(fixture.home, ".orvlet/v2/provider_config.json");
  const providerJson = JSON.parse(await readFile(providerPath, "utf8"));
  providerJson.config.providerConfigRules.providerRules[0].config.access.apiKey = `fixture-${Date.now().toString(36)}`;
  await writeFile(providerPath, JSON.stringify(providerJson));
  const providerConfig = await readFile(providerPath, "utf8").catch(() => "");
  report.observations.providerBaseUrl = /"baseUrl":\s*"([^"]+)"/u.exec(providerConfig)?.[1]?.replace(String(forwardPort), "<port>").replace(lanAddress, "<lan-address>") ?? null;
  assert.equal(report.observations.providerBaseUrl, "http://<lan-address>:<port>/v1", "the provider base URL is this Mac's LAN address, not loopback");
  desktop = await launchDesktop({ modelPort: model.port, reuseFixture: fixture, name: "next-prompt-cloud", watchdogMs: 600_000, extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1", ORVLET_LOCAL_RUNTIME_DETECTION: "off" } });
  const { page } = desktop;
  const input = page.getByTestId("v4-composer-input");
  const ghost = page.getByTestId("composer-ghost-suggestion");

  async function turn(prompt, answer) {
    await input.click();
    await input.fill(prompt);
    await page.getByTestId("v4-composer-send").click();
    await page.getByText(answer, { exact: true }).first().waitFor({ timeout: 120_000 });
    await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 120_000 }).catch(() => undefined);
  }

  // Phase 1: cloud opt-in off (default).
  await turn("FIRST-TURN: say hello", "First answer.");
  await delay(10_000);
  report.observations.cloudOff = { suggestionRequests: suggestionRequests(), ghost: await ghost.count(), agentTurns: model.requests.filter((entry) => entry.offersTools).length };
  await page.screenshot({ path: join(output, "01-cloud-off-no-suggestion.png") });
  const saved = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.equal(saved.promptSuggestions?.nextPromptCloud, undefined, "the cloud opt-in was never set");
  assert.ok(report.observations.cloudOff.agentTurns >= 1, "the turn reached the model");
  assert.equal(report.observations.cloudOff.suggestionRequests, 0, "no suggestion request for a cloud provider by default");
  assert.equal(report.observations.cloudOff.ghost, 0, "no ghost text");
  check("1664 with the next-prompt suggestion on and a cloud provider (base URL on this Mac's LAN address, not loopback), the default leaves the cloud opt-in off: a finished turn made no suggestion request and showed no ghost text", report.observations.cloudOff);

  // Phase 2: Settings → Agent behavior → "Also suggest when the task uses a cloud model".
  await page.getByTestId("task-settings-button").click();
  const nav = page.locator('[data-testid="settings-section-nav-agentBehavior"]');
  await nav.waitFor({ timeout: 20_000 });
  await nav.click();
  const cloudSwitch = page.getByTestId("settings-prompt-suggestions-next-cloud");
  await cloudSwitch.waitFor({ timeout: 20_000 });
  await cloudSwitch.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "02-settings-cloud-switch.png") });
  await cloudSwitch.click();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (JSON.parse(await readFile(settingsPath, "utf8")).promptSuggestions?.nextPromptCloud === true) break;
    await delay(250);
  }
  assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).promptSuggestions?.nextPromptCloud, true, "the opt-in saved on");
  await page.getByTestId("settings-back-button").click();
  await input.waitFor({ timeout: 20_000 });
  const before = suggestionRequests();
  await turn("SECOND-TURN: say hello again", "Second answer.");
  const shown = await ghost.waitFor({ timeout: 45_000 }).then(() => true, () => false);
  await delay(3_000);
  report.observations.cloudOn = { suggestionRequests: suggestionRequests() - before, ghostShown: shown, ghostText: shown ? (await ghost.innerText()).trim() : null };
  await page.screenshot({ path: join(output, "03-cloud-on-ghost.png") });
  assert.equal(report.observations.cloudOn.suggestionRequests, 1, "exactly one suggestion request once the opt-in is on");
  assert.ok(shown, "the ghost text is shown");
  check("1664 after Settings → Agent behavior turned the cloud opt-in on (saved nextPromptCloud: true), the next finished turn made exactly one suggestion request and showed it as ghost text", report.observations.cloudOn);
  assert.deepEqual(desktop.pageErrors ?? [], []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  forwarder.close();
  report.passed = report.errors.length === 0;
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, errors: report.errors }, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
