// The row 1620 real-app workspace-scope check (test-only; specs/messaging-channels.md, "Project
// from a chat"): over WeChat, /project outside the channel's scope is refused and starts nothing,
// a project the owner ticks in Settings is chosen and used, and an unticked one is refused again.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { waitFor } from "./real-app-session.mjs";

const NOT_ALLOWED = "That project is not allowed for this channel. Send /project to see the list.";
const NO_LONGER_ALLOWED = "That project is no longer allowed for this channel. Send /project to choose another.";

/**
 * `ilink` is the WeChat double, `card` the channel's Settings card, `texts()` what the phone got,
 * `defaultProject` the default project's label, `secondWorkspace` the path of a second open
 * project, `turnRequests` the scripted model's agent turns, `stored()` the channel as saved, and
 * `prompt`/`answer` the task text and the model's full answer for the second project.
 */
export async function checkWorkspaceScope({ ilink, card, texts, defaultProject, secondWorkspace, turnRequests, stored, prompt, answer, stepMs }) {
  const started = () => texts().filter((text) => text.startsWith("Started a task in")).length;
  const refused = () => texts().filter((text) => text === NOT_ALLOWED).length;
  const startsBefore = started();
  const turnsBefore = turnRequests.length;
  ilink.deliver({ text: "/project" });
  const list = await waitFor(() => texts().find((text) => text.startsWith("Projects you can choose with /project and a number:")), stepMs, "project list");
  assert.ok(list.includes(`1. ${defaultProject} (default)`) && !list.includes("2."), "only the default project is in scope");
  const attempts = [secondWorkspace, "2", "second-project"];
  for (const [index, attempt] of attempts.entries()) {
    ilink.deliver({ text: `/project ${attempt}` });
    await waitFor(() => refused() === index + 1, stepMs, `refusal ${index + 1}`);
  }
  await delay(1_500);
  assert.equal(started(), startsBefore, "no task was started outside the scope");
  assert.equal(turnRequests.length, turnsBefore, "the model was not called");

  const box = card.getByTestId("settings-messaging-channel-chat-project").first();
  await box.waitFor({ timeout: stepMs });
  const secondName = await box.getAttribute("data-project");
  await box.click();
  await waitFor(async () => (await stored())?.chatWorkspaces?.length === 1, 20_000, "second project ticked");
  ilink.deliver({ text: "/project 2" });
  await waitFor(() => texts().includes(`New tasks from this chat start in ${secondName}.`), stepMs, "second project chosen");
  ilink.deliver({ text: `/new ${prompt}` });
  await waitFor(() => texts().some((text) => text.startsWith(`Started a task in ${secondName} (Ask before changes)`)), stepMs, "task in the second project");
  await waitFor(() => texts().includes(answer), stepMs, "second project answer");

  await box.click();
  await waitFor(async () => (await stored())?.chatWorkspaces?.length === 0, 20_000, "second project unticked");
  const startsBeforeUntick = started();
  ilink.deliver({ text: "/new Row 1620 WeChat after untick: start a task" });
  await waitFor(() => texts().includes(NO_LONGER_ALLOWED), stepMs, "no longer allowed");
  await delay(1_500);
  assert.equal(started(), startsBeforeUntick, "no task after the project left the scope");
  return {
    secondName,
    refusedAttempts: refused(),
    check: `Workspace scope: with only ${defaultProject} in scope, /project with the path of another open project, with 2 and with its name were each refused ("That project is not allowed for this channel.") and no task started and the model was not called; after the owner ticked ${secondName} under Projects a chat may choose, /project 2 chose it and /new started a real task there that answered; after unticking it the next /new was refused ("no longer allowed") and started nothing`,
  };
}
