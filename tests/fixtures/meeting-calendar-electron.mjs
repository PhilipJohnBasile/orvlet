// Real renderer and Local Host persistence with synthetic calendar records from an isolated helper.
// No account is connected, no macOS permission is requested and no meeting data reaches a model.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, readdir, symlink, chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output); await mkdir(output, { recursive: true });
const fixture = await createAcpHome(1);
const desktop = resolve("packages/desktop");
const staging = join(fixture.home, "calendar-app");
await mkdir(join(staging, "resources/apple-data"), { recursive: true });
const manifest = JSON.parse(await readFile(join(desktop, "package.json"), "utf8"));
await writeFile(join(staging, "package.json"), JSON.stringify({ ...manifest, main: join(desktop, "out/main/index.js") }));
for (const item of await readdir(join(desktop, "resources"))) {
  if (item !== "apple-data") await symlink(join(desktop, "resources", item), join(staging, "resources", item));
}
for (const item of ["out", "node_modules", "bundled-agents", "remote-assets"]) await symlink(join(desktop, item), join(staging, item));
const sourceFile = join(fixture.home, "calendar-source.json");
const requestFile = join(fixture.home, "calendar-requests.jsonl");
const helper = join(staging, "resources/apple-data/orvlet-apple-data");
await writeFile(helper, `#!${process.execPath}
import fs from 'node:fs';
if (process.argv[2] !== 'meeting-calendars') process.exit(2);
const request = JSON.parse(process.argv[3]);
const source = JSON.parse(fs.readFileSync(${JSON.stringify(sourceFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(requestFile)}, JSON.stringify(request) + '\\n');
if (source.fail) process.exit(1);
process.stdout.write(JSON.stringify({ calendars: source.calendars, events: source.events.filter(e => request.calendarIds.includes(e.calendarId)), start: request.start, end: request.end, fetchedAt: Date.now(), truncated: false }));
`);
await chmod(helper, 0o755);
const now = Date.now();
const calendars = [{ id: "google", title: "Work", sourceId: "g", sourceName: "Google", sourceType: "caldav" }, { id: "outlook", title: "Team", sourceId: "m", sourceName: "Outlook", sourceType: "exchange" }];
const events = calendars.map((item, i) => ({ calendarId: item.id, calendarName: item.title, sourceId: item.sourceId, sourceName: item.sourceName, eventId: "external:weekly", occurrence: "", title: i ? "Team review" : "Planning sync", start: now + 3_600_000, end: now + 7_200_000, allDay: false, timeZone: "America/New_York", location: "Room 4", url: "https://example.com/meeting", status: "confirmed" }));
const source = { calendars, events, fail: false };
const saveSource = () => writeFile(sourceFile, JSON.stringify(source));
await saveSource();
await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({ chromiumHardwareAcceleration: false, computerUseEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }));
const report = { passed: false, source: JSON.parse(await readFile(join(desktop, "out/metadata/build-meta.json"), "utf8")), checks: [], rendererErrors: [], calendarSource: "Synthetic Google and Exchange records; real helper process boundary, Host persistence and renderer", liveProviderSync: "NOT_RUN" };
let app; let page;
const start = async () => {
  ({ app, page } = await launchDesktop(fixture, "Meeting calendar acceptance", { backgroundAcceptance: true, developmentAppPath: staging }));
  page.on("pageerror", (error) => report.rendererErrors.push(String(error)));
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("orvlet:apple-connectors-status");
    ipcMain.handle("orvlet:apple-connectors-status", () => ({ supported: true, helperAvailable: true, usageDescriptionMissing: [], authorization: { calendar: "granted", reminders: "notDetermined", contacts: "notDetermined" } }));
  });
  await page.getByTestId(`workspace-item-${fixture.workspace}`).click();
  await page.evaluate((workspacePath) => window.dispatchEvent(new CustomEvent("orvlet:project-authoring", { detail: { kind: "meetings", target: { workspacePath } }, cancelable: true })), fixture.workspace);
  await page.getByRole("heading", { name: "Meetings", exact: true }).waitFor();
};
try {
  await start();
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await page.getByRole("button", { name: "Connect calendars", exact: true }).click();
  await page.getByLabel("Work (Google)", { exact: true }).waitFor();
  assert.equal((await readFile(requestFile, "utf8")).includes('"calendarIds":[]'), true);
  await page.getByLabel("Work (Google)", { exact: true }).check();
  await page.getByLabel("Team (Outlook)", { exact: true }).check();
  await page.getByRole("button", { name: "Save calendar selection", exact: true }).click();
  await page.getByRole("heading", { name: "Planning sync", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Team review", exact: true }).waitFor();
  report.checks.push("Explicit connection lists calendars only; selected Google and Exchange calendars populate the agenda.");
  await page.getByRole("article").filter({ has: page.getByRole("heading", { name: "Planning sync", exact: true }) }).getByRole("button", { name: "Open notes", exact: true }).click();
  await page.getByLabel("Your notes", { exact: true }).fill("PRIVATE: keep the release focused");
  await page.getByLabel("Your notes", { exact: true }).blur();
  await waitFor(async () => (await page.getByLabel("Meeting title").inputValue()) === "Planning sync", "linked page");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  source.events[0].title = "Updated planning"; source.events[0].start += 3_600_000; source.events[0].end += 3_600_000; await saveSource();
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("heading", { name: "Updated planning", exact: true }).waitFor();
  await page.getByRole("article").filter({ has: page.getByRole("heading", { name: "Updated planning", exact: true }) }).getByRole("button", { name: "Open notes", exact: true }).click();
  assert.equal(await page.getByLabel("Your notes", { exact: true }).inputValue(), "PRIVATE: keep the release focused");
  report.checks.push("Open notes creates one linked page; renamed and moved events preserve private notes.");
  await quitDesktop(app); app = null; await start();
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await page.getByRole("heading", { name: "Updated planning", exact: true }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Saved meetings" }).getByRole("button").count(), 1);
  report.checks.push("Calendar selection, linked page and notes survive full Electron restart without duplicating meetings.");
  source.events[0].status = "cancelled"; await saveSource();
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByText("Cancelled · existing notes are kept", { exact: true }).waitFor();
  await page.getByRole("navigation", { name: "Saved meetings" }).getByRole("button", { name: /Updated planning/u }).click();
  await page.getByText("This event was cancelled.", { exact: false }).waitFor();
  assert.equal(await page.getByLabel("Your notes", { exact: true }).inputValue(), "PRIVATE: keep the release focused");
  report.checks.push("Cancellation updates the linked event while retaining the user's private notes.");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  source.fail = true; await saveSource(); await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByText("Automatic refresh is paused.", { exact: false }).waitFor();
  await page.screenshot({ path: join(output, "calendar-error.png") });
  source.fail = false; await saveSource(); await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByText("Automatic refresh is paused.", { exact: false }).waitFor({ state: "hidden" });
  await page.screenshot({ path: join(output, "calendar.png") });
  await page.getByRole("button", { name: "Disconnect calendars", exact: true }).click();
  await page.getByRole("button", { name: "Connect calendars", exact: true }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Saved meetings" }).getByRole("button").count(), 1);
  report.checks.push("Read failure is visible with stale data and recovery; disconnect clears the agenda and retains saved notes.");
  assert.deepEqual(report.rendererErrors, []); report.passed = true;
} catch (error) { report.error = String(error); if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {}); throw error; }
finally { if (app) await quitDesktop(app).catch(() => {}); await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report)); }
