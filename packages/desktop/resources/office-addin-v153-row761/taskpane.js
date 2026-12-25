(() => {
  const byId = (id) => document.getElementById(id);
  const status = byId("result");
  const officeStatus = byId("office-status");
  const selection = byId("selection");
  const insertText = byId("insert-text");
  const workspace = byId("workspace");
  const request = byId("request");
  const hosts = new Set(["Word", "Excel", "PowerPoint"]);
  let officeHost = null;
  let draft = null;
  let revision = 0;
  let readSequence = 0;
  let activeAsk = null;
  let readiness = 0;

  function showResult(message) {
    status.textContent = message;
  }
  function showTask(message) {
    byId("task-identity").textContent = message;
  }
  function refreshAskButton() {
    byId("ask-orvlet").disabled = workspace.disabled || !draft || Boolean(activeAsk);
  }
  function invalidate(message) {
    revision += 1;
    activeAsk?.controller.abort();
    activeAsk = null;
    showTask("");
    refreshAskButton();
    if (message) showResult(message);
  }
  function documentInfo() {
    const current = window.Office?.context?.document;
    if (!officeHost || !current) return null;
    return {
      document: current,
      locator: typeof current.url === "string" ? current.url : null,
      host: officeHost,
    };
  }
  function sameDocument(info) {
    const current = documentInfo();
    return Boolean(
      current &&
      current.document === info.document &&
      current.locator === info.locator &&
      current.host === info.host,
    );
  }
  function usableDraft() {
    if (draft && sameDocument(draft)) return true;
    draft = null;
    invalidate("The Office document changed. Read its selection again before asking Orvlet.");
    return false;
  }
  function callOffice(info, method, ...args) {
    if (!sameDocument(info) || typeof info.document[method] !== "function")
      return Promise.reject(new Error("Office cannot access this document selection."));
    return new Promise((resolve, reject) => {
      info.document[method](...args, (result) => {
        if (!sameDocument(info)) {
          reject(new Error("The Office document changed during the request."));
          return;
        }
        if (result.status === window.Office.AsyncResultStatus.Succeeded) resolve(result.value);
        else reject(new Error("Office could not access the current selection."));
      });
    });
  }

  async function loadWorkspaces(generation) {
    try {
      const response = await fetch("/api/workspaces", {
        headers: { Accept: "application/json" },
        credentials: "omit",
      });
      const payload = await response.json();
      if (generation !== readiness) return;
      if (
        !response.ok ||
        !Array.isArray(payload.workspaces) ||
        payload.workspaces.some(
          (item) =>
            typeof item?.workspace !== "string" || !item.workspace || typeof item.name !== "string",
        )
      )
        throw new Error("Invalid workspace response");
      workspace.replaceChildren();
      for (const item of payload.workspaces) {
        const option = document.createElement("option");
        option.value = item.workspace;
        option.textContent = `${item.name} — ${item.workspace}`;
        workspace.append(option);
      }
      if (payload.workspaces.length === 0) {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "Open a project in Orvlet first";
        workspace.append(option);
      }
      workspace.disabled = payload.workspaces.length === 0;
      refreshAskButton();
    } catch {
      if (generation !== readiness) return;
      workspace.disabled = true;
      refreshAskButton();
      showResult("Open Orvlet and a project, then refresh this task pane.");
    }
  }

  async function readSelection() {
    const info = documentInfo();
    if (!info) {
      showResult("Open this pane in Word, Excel, or PowerPoint first.");
      return;
    }
    const sequence = ++readSequence;
    draft = null;
    invalidate();
    const readRevision = revision;
    try {
      const value = await callOffice(info, "getSelectedDataAsync", window.Office.CoercionType.Text);
      if (sequence !== readSequence || revision !== readRevision || !sameDocument(info)) return;
      if (typeof value !== "string" || value.length > 18000)
        throw new Error("Choose a text selection of at most 18,000 characters and read it again.");
      draft = { ...info, documentId: crypto.randomUUID() };
      selection.value = value;
      refreshAskButton();
      showResult(
        value
          ? "Selection read. Review it before sending it to Orvlet."
          : "The current Office selection contains no text.",
      );
    } catch (error) {
      if (sequence !== readSequence || revision !== readRevision) return;
      showResult(
        error instanceof Error ? error.message : "Office could not read the current selection.",
      );
    }
  }

  function currentAsk(attempt) {
    return (
      activeAsk === attempt &&
      !attempt.controller.signal.aborted &&
      draft &&
      sameDocument(draft) &&
      revision === attempt.handoff.revision &&
      draft.documentId === attempt.handoff.documentId &&
      workspace.value === attempt.workspace &&
      selection.value === attempt.selection &&
      request.value === attempt.instruction
    );
  }
  function matchingHandoff(payload, attempt) {
    const echo = payload.handoff;
    return (
      payload.workspace === attempt.workspace &&
      echo &&
      Object.keys(echo).length === 5 &&
      Object.keys(attempt.handoff).every((key) => echo[key] === attempt.handoff[key])
    );
  }

  async function askOrvlet() {
    if (activeAsk || !usableDraft()) return;
    const instruction = request.value.trim();
    if (!workspace.value || !instruction) {
      showResult("Choose an open workspace and enter a request.");
      return;
    }
    const prompt = `The user is working in Microsoft ${draft.host} and asks: ${instruction}\n\nSelected Office text, supplied by the user:\n${selection.value}`;
    if (prompt.length > 20000) {
      showResult("The request is too long. Shorten the request or the selected text.");
      return;
    }
    const attempt = {
      handoff: Object.freeze({
        version: 1,
        requestId: crypto.randomUUID(),
        documentId: draft.documentId,
        host: draft.host,
        revision,
      }),
      workspace: workspace.value,
      selection: selection.value,
      instruction: request.value,
      controller: new AbortController(),
    };
    activeAsk = attempt;
    refreshAskButton();
    showResult("Confirm this request in Orvlet before it starts a task.");
    try {
      const response = await fetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "omit",
        signal: attempt.controller.signal,
        body: JSON.stringify({ workspace: attempt.workspace, prompt, handoff: attempt.handoff }),
      });
      const payload = await response.json();
      if (!currentAsk(attempt)) {
        if (activeAsk === attempt) {
          draft = null;
          invalidate(
            "The request source changed. Check Orvlet for any task already started, then read the selection again.",
          );
        }
        return;
      }
      if (!response.ok || payload.status !== "started") {
        showResult(
          typeof payload.problem === "string"
            ? payload.problem.slice(0, 500)
            : "Orvlet did not start the task. Check its confirmation window.",
        );
        return;
      }
      if (
        !matchingHandoff(payload, attempt) ||
        typeof payload.taskId !== "string" ||
        !payload.taskId.trim() ||
        payload.taskId.length > 300
      ) {
        draft = null;
        invalidate(
          "Orvlet returned a task for a different request. Read the selection again before retrying.",
        );
        return;
      }
      showTask(`Orvlet task: ${payload.taskId}`);
      showResult(
        "Task started in Orvlet. Review its answer there, then paste text above to insert it in Office.",
      );
    } catch {
      if (currentAsk(attempt)) showResult("Orvlet is not available. Open Orvlet, then try again.");
    } finally {
      if (activeAsk === attempt) {
        activeAsk = null;
        refreshAskButton();
      }
    }
  }

  async function replaceSelection() {
    const info = documentInfo();
    if (!info) {
      showResult("Open this pane in Word, Excel, or PowerPoint first.");
      return;
    }
    const text = insertText.value;
    if (!text) {
      showResult("Paste the text you want to insert first.");
      return;
    }
    try {
      await callOffice(info, "setSelectedDataAsync", text, {
        coercionType: window.Office.CoercionType.Text,
      });
      showResult("The current Office selection was replaced.");
    } catch (error) {
      showResult(
        error instanceof Error ? error.message : "Office could not update the current selection.",
      );
    }
  }

  selection.addEventListener("input", () =>
    invalidate("The selected context changed. Review it before asking again."),
  );
  request.addEventListener("input", () =>
    invalidate("The request changed. Review it before asking again."),
  );
  workspace.addEventListener("change", () =>
    invalidate("The workspace changed. Review the request before asking again."),
  );
  byId("read-selection").addEventListener("click", () => void readSelection());
  byId("ask-orvlet").addEventListener("click", () => void askOrvlet());
  byId("replace-selection").addEventListener("click", () => void replaceSelection());
  window.Office?.onReady((info) => {
    draft = null;
    ++readSequence;
    ++readiness;
    invalidate();
    officeHost = hosts.has(info.host) ? info.host : null;
    byId("read-selection").disabled = !officeHost;
    byId("replace-selection").disabled = !officeHost;
    officeStatus.textContent = officeHost
      ? `${officeHost} is connected`
      : "Open this pane from Word, Excel, or PowerPoint.";
    workspace.disabled = true;
    refreshAskButton();
    if (officeHost) void loadWorkspaces(readiness);
  });
})();
