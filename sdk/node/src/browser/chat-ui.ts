// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// The embedded chat UI (specs/embedded-chat-ui.md). It runs in a sandboxed frame with an opaque
// origin, talks only through the MessagePort its parent hands it, renders all text with
// textContent and decides nothing itself: the host's OrvletEmbedHost checks every request.

interface Capabilities {
  approvals: "host" | "embed" | "deny";
  attachments: false | { maxCount: number; maxBytes: number };
  sessions: "single" | "resume";
  cancel: boolean;
}

interface Attachment {
  name: string;
  mimeType: string;
  text?: string;
  data?: string;
}

type Data = Record<string, unknown>;

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function base64(buffer: ArrayBuffer): string {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

export function startOrvletChat(root: HTMLElement): void {
  let port: MessagePort | undefined;
  let nextId = 1;
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let capabilities: Capabilities | undefined;
  let sessionId: string | null = null;
  let running = false;
  let switching = false;
  let pendingSwitch:
    | {
        targetSessionId: string;
        staged: Array<{ event: "session" | "history"; data: Data }>;
        previousStatus: string;
      }
    | undefined;
  let assistant: HTMLElement | undefined;
  let thought: HTMLElement | undefined;
  let attachments: Attachment[] = [];
  const tools = new Map<string, HTMLElement>();
  const approvals = new Map<string, HTMLElement>();

  const bar = el("div", "bar");
  const newButton = el("button", undefined, "New conversation");
  const picker = el("select", "hidden");
  picker.setAttribute("aria-label", "Stored conversations");
  const openButton = el("button", "hidden", "Open");
  const status = el("span", "status", "Connecting…");
  bar.append(newButton, picker, openButton, status);
  const log = el("div", "log");
  log.setAttribute("role", "log");
  // A div, not a form: the sandbox has no allow-forms, so form submission is blocked.
  const composer = el("div", "composer");
  const input = el("textarea");
  input.placeholder = "Message the agent";
  input.setAttribute("aria-label", "Message");
  const chips = el("div", "chips");
  const row = el("div", "row");
  const file = el("input");
  file.type = "file";
  file.multiple = true;
  file.className = "hidden";
  const attachButton = el("button", "hidden", "Attach");
  attachButton.type = "button";
  const sendButton = el("button", "primary", "Send");
  sendButton.type = "button";
  const stopButton = el("button", "hidden", "Stop");
  stopButton.type = "button";
  row.append(attachButton, file, sendButton, stopButton);
  composer.append(input, chips, row);
  root.append(bar, log, composer);

  const scroll = () => (log.scrollTop = log.scrollHeight);
  const notice = (text: string) => {
    log.append(el("div", "notice", text));
    scroll();
  };
  const setStatus = (text: string) => (status.textContent = text);
  const refreshControls = () => {
    const busy = running || switching;
    sendButton.disabled = busy || !port;
    input.disabled = switching || !port;
    stopButton.classList.toggle("hidden", !(running && capabilities?.cancel));
    newButton.disabled = busy || !port;
    openButton.disabled = busy || !port;
    picker.disabled = busy || !port;
  };

  function call(method: string, params?: Data): Promise<unknown> {
    if (!port) return Promise.reject(new Error("Not connected."));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      port!.postMessage({ id, method, ...(params ? { params } : {}) });
    });
  }

  async function safely(work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      notice(error instanceof Error ? error.message : "The request failed.");
    }
  }

  function message(role: "user" | "assistant" | "thought", text: string): HTMLElement {
    const node = el("div", `msg ${role}`, text);
    node.dataset.role = role;
    log.append(node);
    scroll();
    return node;
  }

  function toolCard(data: Data): void {
    const id = str(data.toolCallId);
    let card = tools.get(id);
    if (!card) {
      card = el("div", "card tool");
      card.dataset.toolCallId = id;
      card.append(el("div", "head"), el("div", "meta"), el("pre", "hidden"), el("pre", "hidden"));
      tools.set(id, card);
      log.append(card);
      assistant = undefined;
    }
    const [head, meta, inputPre, outputPre] = Array.from(card.children) as HTMLElement[];
    if (data.title) head!.textContent = str(data.title);
    if (data.status) card.dataset.status = str(data.status);
    meta!.textContent = [str(data.toolKind) || card.dataset.kind || "tool", card.dataset.status ?? ""].filter(Boolean).join(" · ");
    if (data.toolKind) card.dataset.kind = str(data.toolKind);
    if (data.input) {
      inputPre!.textContent = str(data.input);
      inputPre!.classList.remove("hidden");
    }
    if (data.output) {
      outputPre!.textContent = str(data.output);
      outputPre!.classList.remove("hidden");
      outputPre!.dataset.part = "output";
    }
    scroll();
  }

  function render(data: Data): void {
    const kind = str(data.kind);
    if (kind === "agent_message_chunk") {
      thought = undefined;
      assistant ??= message("assistant", "");
      assistant.textContent += str(data.text);
    } else if (kind === "agent_thought_chunk") {
      thought ??= message("thought", "");
      thought.textContent += str(data.text);
    } else if (kind === "user_message_chunk") {
      assistant = undefined;
      message("user", str(data.text));
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      toolCard(data);
    } else if (kind === "plan" && Array.isArray(data.entries)) {
      const card = el("div", "card plan");
      card.append(el("div", "head", "Plan"));
      for (const entry of data.entries as Data[]) card.append(el("div", "meta", `${str(entry.status)}: ${str(entry.text)}`));
      log.append(card);
    }
    scroll();
  }

  function approvalCard(data: Data): void {
    const id = str(data.approvalId);
    const card = el("div", "card approval");
    card.dataset.approvalId = id;
    card.append(el("div", "head", `Approval needed: ${str(data.title) || "tool call"}`));
    if (data.input) card.append(el("pre", undefined, str(data.input)));
    const state = el("div", "meta");
    card.append(state);
    if (data.decidedBy === "host") {
      state.textContent = "Waiting for approval in the host application.";
    } else if (Array.isArray(data.options) && data.options.length > 0) {
      state.textContent = "Choose an option.";
      const actions = el("div", "actions");
      for (const option of data.options as Data[]) {
        const button = el("button", option.kind === "allow_once" ? "primary" : undefined, str(option.name));
        button.type = "button";
        button.dataset.optionKind = str(option.kind);
        button.addEventListener("click", () =>
          void safely(async () => {
            await call("approval.answer", { approvalId: id, optionId: str(option.optionId) });
          }),
        );
        actions.append(button);
      }
      card.append(actions);
    }
    approvals.set(id, card);
    log.append(card);
    assistant = undefined;
    scroll();
  }

  function resolved(data: Data): void {
    const card = approvals.get(str(data.approvalId));
    if (!card) return;
    card.dataset.outcome = str(data.outcome);
    card.querySelector(".actions")?.remove();
    const state = card.querySelector(".meta");
    const outcome = data.outcome === "selected" ? (str(data.optionKind).startsWith("allow") ? "Allowed" : "Denied") : data.outcome === "withdrawn" ? "Withdrawn" : "Denied";
    if (state) state.textContent = outcome;
  }

  function applyEvent(event: string, data: Data): void {
    if (event === "session") {
      const fresh = data.resumed === true || str(data.sessionId) !== sessionId;
      sessionId = str(data.sessionId);
      if (fresh) {
        log.replaceChildren();
        tools.clear();
        approvals.clear();
        assistant = thought = undefined;
      }
      setStatus(`${data.resumed ? "Resumed" : "New"} conversation ${sessionId.slice(0, 8)}`);
      root.dataset.sessionId = sessionId;
    } else if (event === "history" || event === "update") {
      render(data);
    } else if (event === "approval") {
      approvalCard(data);
    } else if (event === "approval_resolved") {
      resolved(data);
    } else if (event === "turn_end") {
      running = false;
      assistant = thought = undefined;
      root.dataset.stopReason = str(data.stopReason);
      if (data.stopReason !== "end_turn") notice(data.stopReason === "cancelled" ? "Stopped." : `Turn ended: ${str(data.stopReason)}.`);
      refreshControls();
      void refreshSessions();
    } else if (event === "error") {
      notice(str(data.message) || "Something went wrong.");
    }
  }

  function onEvent(event: string, data: Data): void {
    if (
      pendingSwitch &&
      ((event === "session" && data.resumed === true && str(data.sessionId) === pendingSwitch.targetSessionId) ||
        event === "history")
    ) {
      pendingSwitch.staged.push({ event, data });
      return;
    }
    applyEvent(event, data);
  }

  async function refreshSessions(): Promise<void> {
    if (capabilities?.sessions !== "resume") return;
    const result = (await call("session.list")) as { sessions: Array<{ sessionId: string; title?: string; updatedAt?: string }> };
    picker.replaceChildren(...result.sessions.map((entry) => {
      const option = el("option", undefined, entry.title || entry.sessionId.slice(0, 8));
      option.value = entry.sessionId;
      return option;
    }));
    picker.classList.toggle("hidden", result.sessions.length === 0);
    openButton.classList.toggle("hidden", result.sessions.length === 0);
  }

  async function readAttachment(source: File): Promise<Attachment> {
    const mimeType = source.type || "text/plain";
    if (IMAGE_TYPES.includes(mimeType)) return { name: source.name, mimeType, data: base64(await source.arrayBuffer()) };
    return { name: source.name, mimeType, text: await source.text() };
  }

  function showChips(): void {
    chips.replaceChildren(...attachments.map((entry) => el("span", "chip", entry.name)));
  }

  async function resumeSession(targetSessionId: string): Promise<void> {
    if (!targetSessionId || running || switching) return;
    const currentSwitch = {
      targetSessionId,
      staged: [] as Array<{ event: "session" | "history"; data: Data }>,
      previousStatus: status.textContent ?? "",
    };
    switching = true;
    pendingSwitch = currentSwitch;
    setStatus(`Resuming conversation ${targetSessionId.slice(0, 8)}…`);
    refreshControls();
    try {
      await call("session.resume", { sessionId: targetSessionId });
      const staged = currentSwitch.staged;
      pendingSwitch = undefined;
      switching = false;
      if (staged.length > 0) {
        for (const entry of staged) applyEvent(entry.event, entry.data);
      } else {
        setStatus(`Resumed conversation ${targetSessionId.slice(0, 8)}`);
      }
    } catch (error) {
      pendingSwitch = undefined;
      switching = false;
      setStatus(currentSwitch.previousStatus);
      throw error;
    } finally {
      refreshControls();
    }
  }

  newButton.addEventListener("click", () =>
    void safely(async () => {
      if (running || switching) return;
      switching = true;
      refreshControls();
      try {
        await call("session.new");
      } finally {
        switching = false;
        refreshControls();
      }
    }),
  );
  openButton.addEventListener("click", () => void safely(() => resumeSession(picker.value)));
  attachButton.addEventListener("click", () => file.click());
  file.addEventListener("change", () =>
    void safely(async () => {
      attachments = [...attachments, ...(await Promise.all(Array.from(file.files ?? []).map(readAttachment)))];
      file.value = "";
      showChips();
    }),
  );
  stopButton.addEventListener("click", () => void safely(() => call("cancel")));
  const submit = () => {
    if (running || switching || !port) return;
    const text = input.value;
    if (!text.trim() && attachments.length === 0) return;
    void safely(async () => {
      if (!sessionId) sessionId = ((await call("session.new")) as { sessionId: string }).sessionId;
      const sent = attachments;
      running = true;
      refreshControls();
      message("user", [text, ...sent.map((entry) => `[attached ${entry.name}]`)].filter(Boolean).join("\n"));
      assistant = undefined;
      try {
        await call("prompt", { text, ...(sent.length > 0 ? { attachments: sent } : {}) });
      } catch (error) {
        running = false;
        refreshControls();
        throw error;
      }
      input.value = "";
      attachments = [];
      showChips();
    });
  };
  sendButton.addEventListener("click", submit);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (!sendButton.disabled) submit();
    }
  });

  window.addEventListener("message", (event) => {
    const data = event.data as Data | null;
    if (port || event.source !== window.parent || event.ports.length !== 1 || data?.type !== "orvlet-embed-port") return;
    port = event.ports[0]!;
    port.onmessage = (incoming) => {
      const payload = incoming.data as Data;
      if (payload?.type === "response") {
        const waiter = waiting.get(payload.id as number);
        if (!waiter) return;
        waiting.delete(payload.id as number);
        if (payload.ok) waiter.resolve(payload.result);
        else waiter.reject(new Error(str((payload.error as Data | undefined)?.message) || "The request was refused."));
      } else if (payload?.type === "event") {
        onEvent(str(payload.event), (payload.data as Data) ?? {});
      }
    };
    port.start();
    void safely(async () => {
      const hello = (await call("hello")) as { capabilities: Capabilities; sessionId: string | null; running: boolean };
      capabilities = hello.capabilities;
      sessionId = hello.sessionId;
      running = hello.running;
      attachButton.classList.toggle("hidden", !capabilities.attachments);
      setStatus(sessionId ? `Conversation ${sessionId.slice(0, 8)}` : "Ready");
      if (sessionId) root.dataset.sessionId = sessionId;
      root.dataset.ready = "true";
      refreshControls();
      await refreshSessions();
    });
  });
  refreshControls();
}

if (typeof document !== "undefined" && document.body?.hasAttribute("data-orvlet-chat")) {
  startOrvletChat(document.querySelector("main") ?? document.body);
}
