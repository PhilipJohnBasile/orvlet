importScripts("page-share.js");
const PROTOCOL_VERSION = 1;
const MAX_MESSAGE_LENGTH = 8 * 1024 * 1024;
const DEBUGGER_METHODS = new Set([
  "Target.setDiscoverTargets", "Target.createTarget", "Target.attachToTarget", "Target.detachFromTarget",
  "Target.activateTarget", "Target.closeTarget", "Target.getTargets", "Page.enable", "Page.navigate",
  "Page.getNavigationHistory", "Page.navigateToHistoryEntry", "Page.reload", "Page.handleJavaScriptDialog",
  "Page.captureScreenshot", "Page.getLayoutMetrics", "Page.getFrameTree", "Page.createIsolatedWorld",
  "Runtime.enable", "Runtime.evaluate", "Runtime.callFunctionOn", "Runtime.releaseObject",
  "Runtime.terminateExecution", "Network.enable", "Network.getResponseBody", "Log.enable", "DOM.enable",
  "DOM.describeNode", "DOM.getContentQuads", "DOM.getNodeForLocation", "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent", "Emulation.clearDeviceMetricsOverride", "Emulation.setDeviceMetricsOverride",
  "Emulation.setEmulatedMedia",
]);
const DEBUGGER_EVENTS = new Set([
  "Page.loadEventFired", "Page.frameNavigated", "Page.javascriptDialogOpening", "Page.javascriptDialogClosed",
  "Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Log.entryAdded", "Network.requestWillBeSent",
  "Network.requestWillBeSentExtraInfo", "Network.responseReceived", "Network.responseReceivedExtraInfo",
  "Network.loadingFinished", "Network.loadingFailed", "Target.targetDestroyed", "Target.detachedFromTarget",
  "Target.targetInfoChanged",
]);

let socket = null;
let pairing = false;
let rootSessionsByTab = new Map();
let tabsByTarget = new Map();
let targetsByTab = new Map();
let tabsBySession = new Map();
let debuggerSessions = new Map();

const pageShare = createPageShare(chrome, (value) => post(value));
pageShare.install();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !isRecord(message)) return false;
  if (message.type === "status") {
    sendResponse({ connected: isConnected(), pairing });
    return false;
  }
  if (message.type === "pair" && typeof message.code === "string") {
    pair(message.code).then(sendResponse, (error) => sendResponse({ error: messageOf(error) }));
    return true;
  }
  if (message.type === "disconnect") {
    disconnect().then(() => sendResponse({ connected: false }), (error) => sendResponse({ error: messageOf(error) }));
    return true;
  }
  return false;
});

chrome.debugger.onEvent.addListener((debuggee, method, params) => {
  if (!isConnected() || typeof debuggee.tabId !== "number" || !DEBUGGER_EVENTS.has(method)) return;
  const tabId = debuggee.tabId;
  if (!targetsByTab.has(tabId)) return;
  const sessionId = rootSessionsByTab.get(tabId);
  if (!sessionId) return;
  const eventParams = isRecord(params) ? params : {};
  const detachedSessionId =
    method === "Target.detachedFromTarget" && typeof eventParams.sessionId === "string"
      ? debuggerSessions.get(eventParams.sessionId)
      : undefined;
  post({
    type: "event",
    method,
    params: detachedSessionId ? { ...eventParams, sessionId: detachedSessionId } : eventParams,
    sessionId,
  });
});

chrome.debugger.onDetach.addListener((debuggee, reason) => {
  if (typeof debuggee.tabId !== "number") return;
  const tabId = debuggee.tabId;
  const detachedSessionId = debuggee.sessionId
    ? debuggerSessions.get(debuggee.sessionId)
    : rootSessionsByTab.get(tabId);
  const rootSessionId = rootSessionsByTab.get(tabId);
  if (detachedSessionId && rootSessionId) {
    post({
      type: "event",
      method: "Target.detachedFromTarget",
      params: { sessionId: detachedSessionId, reason },
      sessionId: rootSessionId,
    });
    const owner = tabsBySession.get(detachedSessionId);
    tabsBySession.delete(detachedSessionId);
    if (owner?.debuggerSessionId) debuggerSessions.delete(owner.debuggerSessionId);
  }
  if (!debuggee.sessionId) {
    rootSessionsByTab.delete(tabId);
    forgetSessionsForTab(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const targetId = targetsByTab.get(tabId);
  if (!targetId) return;
  post({ type: "event", method: "Target.targetDestroyed", params: { targetId } });
  forgetTab(tabId);
});

async function pair(code) {
  if (isConnected() || pairing) throw new Error("Disconnect the existing Orvlet connection first.");
  const details = parsePairingCode(code);
  pairing = true;
  try {
    await connect(details);
    return { connected: true };
  } finally {
    pairing = false;
  }
}

function parsePairingCode(code) {
  const value = code.trim();
  if (!value || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("Enter the current pairing code from Orvlet.");
  }
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
    const bytes = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
    const details = JSON.parse(new TextDecoder().decode(bytes));
    const endpoint = new URL(details.endpoint);
    if (
      details.version !== PROTOCOL_VERSION ||
      typeof details.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(details.token) ||
      endpoint.protocol !== "ws:" || endpoint.hostname !== "127.0.0.1" ||
      Number(endpoint.port) < 1024 || Number(endpoint.port) > 65535 ||
      endpoint.pathname !== "/orvlet-browser-use" || endpoint.search || endpoint.hash
    ) throw new Error("invalid");
    return { endpoint: endpoint.href, token: details.token };
  } catch {
    throw new Error("The pairing code is invalid or has expired.");
  }
}

function connect(details) {
  return new Promise((resolve, reject) => {
    const candidate = new WebSocket(details.endpoint);
    socket = candidate;
    let complete = false;
    const timer = setTimeout(() => {
      if (complete) return;
      complete = true;
      candidate.close();
      socket = null;
      reject(new Error("Orvlet did not confirm the connection in time."));
    }, 8000);

    candidate.addEventListener("open", () => {
      candidate.send(JSON.stringify({
        type: "hello", version: PROTOCOL_VERSION, token: details.token,
        extensionVersion: chrome.runtime.getManifest().version,
      }));
    }, { once: true });
    candidate.addEventListener("message", (event) => {
      const message = parseMainMessage(event.data);
      if (!message) {
        candidate.close(1008, "Invalid Orvlet message.");
        return;
      }
      if (!complete) {
        if (message.type !== "helloAck" || message.version !== PROTOCOL_VERSION) return;
        complete = true;
        clearTimeout(timer);
        resetTabState();
        resolve();
        return;
      }
      void handleMainMessage(message);
    });
    candidate.addEventListener("close", () => {
      if (!complete) {
        complete = true;
        clearTimeout(timer);
        socket = null;
        reject(new Error("Orvlet refused the extension connection. Generate a new pairing code."));
      } else if (socket === candidate) {
        void detachAll();
        socket = null;
      }
    });
    candidate.addEventListener("error", () => {
      if (!complete) {
        complete = true;
        clearTimeout(timer);
        socket = null;
        reject(new Error("Could not connect to Orvlet on this computer."));
      }
    });
  });
}

async function handleMainMessage(message) {
  if (message.type === "ping") {
    post({ type: "pong" });
    return;
  }
  if (message.type === "pageRequest") {
    await pageShare.handleRequest(message);
    return;
  }
  if (message.type !== "command") return;
  if (!Number.isSafeInteger(message.id) || message.id <= 0 || !DEBUGGER_METHODS.has(message.method) || !isRecord(message.params)) {
    socket?.close(1008, "Invalid browser command.");
    return;
  }
  try {
    const result = await executeDebuggerCommand(message);
    post({ type: "response", id: message.id, result: result === undefined ? null : result });
  } catch (error) {
    post({ type: "response", id: message.id, error: messageOf(error).slice(0, 4096) });
  }
}

async function executeDebuggerCommand(message) {
  const { method, params, sessionId } = message;
  switch (method) {
    case "Target.setDiscoverTargets":
      return {};
    case "Target.createTarget": {
      if (params.url !== "about:blank") throw new Error("Orvlet tabs must start at about:blank.");
      const tab = await chrome.tabs.create({ url: "about:blank", active: params.background !== true });
      if (typeof tab.id !== "number") throw new Error("Chrome did not create an Orvlet tab.");
      const targetId = crypto.randomUUID();
      tabsByTarget.set(targetId, tab.id);
      targetsByTab.set(tab.id, targetId);
      return { targetId };
    }
    case "Target.attachToTarget": {
      const targetId = stringField(params.targetId);
      const tabId = tabsByTarget.get(targetId);
      if (!sessionId) {
        if (tabId === undefined) throw new Error("Orvlet can attach only to a tab it created.");
        const current = rootSessionsByTab.get(tabId);
        if (current) return { sessionId: current };
        await chrome.debugger.attach({ tabId }, "1.3");
        const attachedSessionId = crypto.randomUUID();
        rootSessionsByTab.set(tabId, attachedSessionId);
        tabsBySession.set(attachedSessionId, { tabId, root: true });
        return { sessionId: attachedSessionId };
      }
      const parent = tabsBySession.get(sessionId);
      if (!parent || (tabId !== undefined && tabId !== parent.tabId)) {
        throw new Error("Orvlet cannot attach a different browser tab.");
      }
      const parentSession = parent.root ? rootSessionsByTab.get(parent.tabId) : parent.debuggerSessionId;
      const attached = await chrome.debugger.sendCommand(
        { tabId: parent.tabId, ...(parentSession ? { sessionId: parentSession } : {}) },
        method,
        params,
      );
      const debuggerSessionId = isRecord(attached) && typeof attached.sessionId === "string" ? attached.sessionId : "";
      if (!debuggerSessionId) throw new Error("Chrome did not attach the requested page frame.");
      const childSessionId = crypto.randomUUID();
      tabsBySession.set(childSessionId, { tabId: parent.tabId, root: false, debuggerSessionId });
      debuggerSessions.set(debuggerSessionId, childSessionId);
      return { sessionId: childSessionId };
    }
    case "Target.detachFromTarget": {
      const detachId = stringField(params.sessionId);
      const owner = tabsBySession.get(detachId);
      if (!owner) return {};
      if (owner.root) {
        await chrome.debugger.detach({ tabId: owner.tabId });
        rootSessionsByTab.delete(owner.tabId);
        forgetSessionsForTab(owner.tabId);
      } else {
        const rootSessionId = rootSessionsByTab.get(owner.tabId);
        await chrome.debugger.sendCommand(
          { tabId: owner.tabId, ...(rootSessionId ? { sessionId: rootSessionId } : {}) },
          method,
          { sessionId: owner.debuggerSessionId },
        );
        tabsBySession.delete(detachId);
        if (owner.debuggerSessionId) debuggerSessions.delete(owner.debuggerSessionId);
      }
      return {};
    }
    case "Target.activateTarget": {
      const targetId = stringField(params.targetId);
      const tabId = tabsByTarget.get(targetId);
      if (tabId === undefined) throw new Error("Orvlet can activate only a tab it created.");
      await chrome.tabs.update(tabId, { active: true });
      return {};
    }
    case "Target.closeTarget": {
      const targetId = stringField(params.targetId);
      const tabId = tabsByTarget.get(targetId);
      if (tabId === undefined) throw new Error("Orvlet can close only a tab it created.");
      const rootSessionId = rootSessionsByTab.get(tabId);
      if (rootSessionId) await chrome.debugger.detach({ tabId }).catch(() => undefined);
      await chrome.tabs.remove(tabId);
      forgetTab(tabId);
      return { success: true };
    }
    default:
      break;
  }

  const ownerSessionId = sessionId;
  if (!ownerSessionId) throw new Error("The browser command has no Orvlet-owned tab session.");
  const owner = tabsBySession.get(ownerSessionId);
  if (!owner || !targetsByTab.has(owner.tabId)) throw new Error("The Orvlet browser tab is no longer available.");
  const debuggee = { tabId: owner.tabId, ...(owner.root ? {} : { sessionId: owner.debuggerSessionId }) };
  if (method === "Target.getTargets") {
    const targetId = targetsByTab.get(owner.tabId);
    return { targetInfos: targetId ? [{ targetId, type: "page", title: "", url: "about:blank", attached: true }] : [] };
  }
  return await chrome.debugger.sendCommand(debuggee, method, params);
}

async function disconnect() {
  const current = socket;
  socket = null;
  if (current && current.readyState === WebSocket.OPEN) current.close(1000, "Disconnected by the user.");
  await detachAll();
}

async function detachAll() {
  const tabIds = [...rootSessionsByTab.keys()];
  await Promise.allSettled(tabIds.map((tabId) => chrome.debugger.detach({ tabId })));
  resetTabState();
}

function forgetSessionsForTab(tabId) {
  for (const [sessionId, owner] of tabsBySession) {
    if (owner.tabId !== tabId) continue;
    tabsBySession.delete(sessionId);
    if (owner.debuggerSessionId) debuggerSessions.delete(owner.debuggerSessionId);
  }
}

function forgetTab(tabId) {
  const targetId = targetsByTab.get(tabId);
  if (targetId) tabsByTarget.delete(targetId);
  targetsByTab.delete(tabId);
  rootSessionsByTab.delete(tabId);
  forgetSessionsForTab(tabId);
}

function resetTabState() {
  rootSessionsByTab = new Map();
  tabsByTarget = new Map();
  targetsByTab = new Map();
  tabsBySession = new Map();
  debuggerSessions = new Map();
}

function post(value) {
  if (!isConnected()) return false;
  const raw = JSON.stringify(value);
  if (raw.length > MAX_MESSAGE_LENGTH) {
    socket.close(1009, "Orvlet message is too large.");
    return false;
  }
  try {
    socket.send(raw);
    return true;
  } catch {
    socket.close(1011, "Orvlet transport failed.");
    return false;
  }
}

function parseMainMessage(raw) {
  if (typeof raw !== "string" || raw.length > MAX_MESSAGE_LENGTH) return null;
  try {
    const value = JSON.parse(raw);
    if (!isRecord(value) || typeof value.type !== "string") return null;
    if (value.type === "helloAck" && value.version === PROTOCOL_VERSION) return value;
    if (value.type === "ping") return value;
    if (value.type === "pageRequest" && Number.isSafeInteger(value.id) && value.id > 0 &&
      (value.op === "listTabs" || (value.op === "tabText" && Number.isInteger(value.tabId) && value.tabId >= 0))) return value;
    if (value.type === "command" && Number.isSafeInteger(value.id) && value.id > 0 &&
      DEBUGGER_METHODS.has(value.method) && isRecord(value.params) &&
      (value.sessionId === undefined || (typeof value.sessionId === "string" && value.sessionId.length <= 128))) return value;
    return null;
  } catch {
    return null;
  }
}

function isConnected() {
  return socket?.readyState === WebSocket.OPEN;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value) {
  if (typeof value !== "string" || !value || value.length > 256) throw new Error("The browser command is invalid.");
  return value;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
