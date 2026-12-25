// Scripted local model for the browser-subagent Electron acceptance. The browser result is only
// reported as successful after the child's real node_repl response includes the changed DOM.
import { startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

export const BROWSER_SUBAGENT_MARKER = "[[ROW94_BROWSER_SUBAGENT_E2E]]";
export const BROWSER_SUBAGENT_TOOL_NAMES = [
  "Skill",
  "mcp__node_repl__js",
  "RespondToCoordinator",
].sort();

export async function createBrowserSubagentModel(pageUrl) {
  const marker = BROWSER_SUBAGENT_MARKER;
  const browserToolName = "mcp__node_repl__js";
  const skillToolName = "Skill";
  const browserCode = (body) => `
const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;
if (!browserPluginRoot) throw new Error("Browser plugin root is unavailable in the node_repl host");
const { join } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const { setupBrowserRuntime } = await import(pathToFileURL(join(browserPluginRoot, "scripts", "browser-client.mjs")).href);
await setupBrowserRuntime({ globals: globalThis });
const browser = await agent.browsers.get("iab");
${body}
`;
  const messagesOf = (body) => body.messages ?? [];
  const toolNamesOf = (body) =>
    (body.tools ?? []).map((tool) => tool.function?.name).filter(Boolean);
  const readableToolContent = (content) => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) =>
          part && typeof part === "object" && typeof part.text === "string" ? part.text : "",
        )
        .filter(Boolean)
        .join("\n");
    }
    return JSON.stringify(content ?? "");
  };
  const lastToolOutput = (body) => {
    const message = [...messagesOf(body)].reverse().find((entry) => entry.role === "tool");
    return readableToolContent(message?.content);
  };
  const jsonAfterMarker = (output, markerText) => {
    const markerOffset = output.indexOf(markerText);
    if (markerOffset < 0) return undefined;
    const start = output.indexOf("[", markerOffset + markerText.length);
    if (start < 0) return undefined;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < output.length; index += 1) {
      const character = output[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') inString = true;
      else if (character === "[" || character === "{") depth += 1;
      else if (character === "]" || character === "}") {
        depth -= 1;
        if (depth === 0) return JSON.parse(output.slice(start, index + 1));
      }
    }
    return undefined;
  };
  const selectedTabId = (output) => {
    const match = output.match(/ROW94_SELECTED_TAB:("(?:\\.|[^"\\])*")/u);
    return match ? JSON.parse(match[1]) : undefined;
  };

  let parentDelegated = false;
  let skillCalls = 0;
  let skillsVerified = false;
  let browserStep = 0;
  let browserToolCallId = 0;
  let browserFailure;
  const parentRequests = [];
  const browserRequests = [];
  const browserToolCalls = [];
  const browserToolSets = [];
  const browserObservations = {};
  const model = await startFakeModel([], {
    respond: (body) => {
      const toolNames = toolNamesOf(body);
      const messages = messagesOf(body);
      const messageText = messages
        .map((message) => readableToolContent(message.content))
        .join("\n");
      const normalizedMessageText = messageText.replaceAll("`", "");
      const serializedMessages = JSON.stringify(messages);
      if (toolNames.includes(browserToolName) && !toolNames.includes("Agent")) {
        browserRequests.push(body);
        browserToolSets.push([...toolNames].sort());
        const previousOutput = lastToolOutput(body);
        if (!toolNames.includes(skillToolName)) {
          browserFailure = "The browser child did not receive its profile-declared Skill tool";
          return { text: [`Browser acceptance failed: ${browserFailure}`] };
        }
        if (skillCalls === 0) {
          skillCalls = 1;
          return {
            toolCall: {
              id: "call_browser_skill_control",
              name: skillToolName,
              arguments: { skill: "control-browser" },
            },
          };
        }
        if (skillCalls === 1) {
          if (!previousOutput.includes('<skill_content name="control-browser">')) {
            browserFailure = "The browser child did not receive the control-browser skill content";
            skillCalls = 3;
            return { text: [`Browser acceptance failed: ${browserFailure}`] };
          }
          skillCalls = 2;
          return {
            toolCall: {
              id: "call_browser_skill_web_gui",
              name: skillToolName,
              arguments: { skill: "web-gui-tester" },
            },
          };
        }
        if (skillCalls === 2) {
          if (!previousOutput.includes('<skill_content name="web-gui-tester">')) {
            browserFailure = "The browser child did not receive the web-gui-tester skill content";
            skillCalls = 3;
            return { text: [`Browser acceptance failed: ${browserFailure}`] };
          }
          skillCalls = 3;
          skillsVerified = true;
        }
        if (!skillsVerified) {
          browserFailure =
            "The browser child started browser work before loading both profile-declared skills";
          return { text: [`Browser acceptance failed: ${browserFailure}`] };
        }

        const steps = [
          [
            "Read the browser instructions",
            browserCode("nodeRepl.write(await browser.documentation());"),
          ],
          [
            "Check visible user tabs",
            browserCode(
              `
const deadline = Date.now() + 5_000;
let userTabs = [];
do {
  userTabs = await browser.user.openTabs();
  if (userTabs.length > 0) break;
  await new Promise((resolve) => setTimeout(resolve, 100));
} while (Date.now() < deadline);
nodeRepl.write("ROW94_BACKEND:" + JSON.stringify({ id: browser.browserId, type: browser.type, generation: browser.generation, available: await agent.browsers.list() }) + "\\nROW94_USER_TABS:" + JSON.stringify(userTabs));`,
            ),
          ],
          [
            "List controlled Browser tabs",
            browserCode(
              'nodeRepl.write("ROW94_CONTROLLED_TABS:" + JSON.stringify(await browser.tabs.list()));',
            ),
          ],
        ];
        if (browserStep === 2) {
          browserObservations.backendResponse = previousOutput.slice(0, 2_000);
          const userTabs = jsonAfterMarker(previousOutput, "ROW94_USER_TABS:");
          if (!Array.isArray(userTabs)) {
            browserFailure = "The user-tab observation did not return a tab list";
            browserStep += 1;
            return { text: [`Browser acceptance failed: ${browserFailure}`] };
          }
          browserObservations.userTabs = userTabs.map(({ url, title, active }) => ({
            url,
            title,
            active,
          }));
          browserObservations.userTargetTab = userTabs.find((tab) => tab.url === pageUrl);
        }
        if (browserStep < steps.length) {
          const [title, code] = steps[browserStep++];
          browserToolCalls.push({ title, code });
          return {
            toolCall: {
              id: `call_browser_${++browserToolCallId}`,
              name: browserToolName,
              arguments: { title, code },
            },
          };
        }
        if (browserStep === steps.length) {
          browserObservations.controlledTabsResponse = previousOutput.slice(0, 2_000);
          const tabs = jsonAfterMarker(previousOutput, "ROW94_CONTROLLED_TABS:");
          browserObservations.controlledTabs = tabs;
          const controlledTarget = Array.isArray(tabs)
            ? tabs.find((tab) => tab.url === pageUrl)
            : undefined;
          const userTarget = browserObservations.userTargetTab;
          const target = controlledTarget ?? userTarget;
          const tabId = target?.id;
          if (typeof tabId !== "string" || tabId.length === 0) {
            browserFailure = `The controlled tab list did not identify ${pageUrl}`;
            browserStep += 1;
            return { text: [`Browser acceptance failed: ${browserFailure}`] };
          }
          browserObservations.targetTab = {
            tabId,
            url: target.url,
            title: target.title,
            active: target.active,
            source: controlledTarget ? "controlled" : "claimed-user",
          };
          const title = controlledTarget
            ? "Read the target tab's DOM snapshot"
            : "Claim the user Browser tab and read its DOM snapshot";
          const code =
            browserCode(`${controlledTarget ? "const tab = await browser.tabs.get" : "const tab = await browser.user.claimTab"}(${JSON.stringify(tabId)});
const snapshot = await tab.playwright.domSnapshot();
nodeRepl.write("ROW94_SELECTED_TAB:" + JSON.stringify(${JSON.stringify(tabId)}) + "\\nROW94_BEFORE:" + snapshot);`);
          browserStep += 1;
          browserToolCalls.push({ title, code });
          return {
            toolCall: {
              id: `call_browser_${++browserToolCallId}`,
              name: browserToolName,
              arguments: { title, code },
            },
          };
        }
        if (browserStep === steps.length + 1) {
          browserObservations.domAttemptResponse = previousOutput.slice(0, 4_000);
          if (
            !previousOutput.includes("ROW94_BEFORE:") ||
            !previousOutput.includes("Before click") ||
            !previousOutput.includes("Change heading")
          ) {
            browserFailure = "The child did not ground its action in the expected DOM snapshot";
            browserStep += 1;
            return { text: [`Browser acceptance failed: ${browserFailure}`] };
          }
          browserObservations.beforeSnapshot = previousOutput
            .slice(previousOutput.indexOf("ROW94_BEFORE:") + "ROW94_BEFORE:".length)
            .slice(0, 2_000);
          const tabId = selectedTabId(previousOutput);
          if (typeof tabId !== "string" || tabId.length === 0) {
            browserFailure = `The controlled tab list did not identify ${pageUrl}`;
            browserStep += 1;
            return { text: [`Browser acceptance failed: ${browserFailure}`] };
          }
          const title = "Click the snapshot-proven button and read the result";
          const code = browserCode(`const tab = await browser.tabs.get(${JSON.stringify(tabId)});
await tab.playwright.getByRole("button", { name: "Change heading" }).click();
nodeRepl.write("ROW94_AFTER:" + await tab.playwright.domSnapshot());`);
          browserStep += 1;
          browserToolCalls.push({ title, code });
          return {
            toolCall: {
              id: `call_browser_${++browserToolCallId}`,
              name: browserToolName,
              arguments: { title, code },
            },
          };
        }
        if (browserStep === steps.length + 2) {
          if (!previousOutput.includes("ROW94_AFTER:") || !previousOutput.includes("After click")) {
            browserFailure = "The page did not show the expected heading after the child click";
            browserStep += 1;
            return { text: [`Browser acceptance failed: ${browserFailure}`] };
          }
          browserObservations.afterSnapshot = previousOutput
            .slice(previousOutput.indexOf("ROW94_AFTER:") + "ROW94_AFTER:".length)
            .slice(0, 2_000);
          browserStep += 1;
          return {
            text: [
              `The browser tab at ${pageUrl} showed “Before click”. I clicked “Change heading” and verified “After click”.`,
            ],
          };
        }
        return {
          text: [
            browserFailure
              ? `Browser acceptance failed: ${browserFailure}`
              : "Browser child finished.",
          ],
        };
      }

      if (serializedMessages.includes(marker)) {
        parentRequests.push(body);
        if (!parentDelegated) {
          if (!toolNames.includes("Agent")) {
            return { text: ["BROWSER_SUBAGENT_E2E_FAILED: Agent tool was not offered."] };
          }
          if (
            !normalizedMessageText.includes("Hand this task to the browser subagent") ||
            !normalizedMessageText.includes('subagent_type: "browser"')
          ) {
            return {
              text: [
                "BROWSER_SUBAGENT_E2E_FAILED: /browser did not expand to the bundled command instructions.",
              ],
            };
          }
          parentDelegated = true;
          return {
            toolCall: {
              id: "call_browser_agent",
              name: "Agent",
              arguments: {
                description: "Inspect and interact with the localhost browser fixture",
                prompt: `Open ${pageUrl}. Read the DOM snapshot, click the button named Change heading, verify the heading changes from Before click to After click, and report the page URL and both heading values.`,
                subagent_type: "browser",
              },
            },
          };
        }
        const childReport = lastToolOutput(body);
        const toolOutput =
          childReport.includes("After click") &&
          childReport.includes("Before click") &&
          childReport.includes(pageUrl);
        return {
          text: [
            toolOutput && !browserFailure
              ? `BROWSER_SUBAGENT_E2E_COMPLETE: The browser subagent inspected ${pageUrl}, clicked Change heading, and verified Before click → After click.`
              : `BROWSER_SUBAGENT_E2E_FAILED: ${browserFailure ?? "The browser subagent result did not include the observed page change."}`,
          ],
        };
      }
      return undefined;
    },
  });

  return {
    model,
    parentRequests,
    browserRequests,
    browserToolCalls,
    browserToolSets,
    browserObservations,
    get parentDelegated() {
      return parentDelegated;
    },
    get skillCalls() {
      return skillCalls;
    },
    get browserStep() {
      return browserStep;
    },
    get browserFailure() {
      return browserFailure;
    },
  };
}
