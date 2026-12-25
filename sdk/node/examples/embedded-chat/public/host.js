// The host page: mounts the embedded chat UI in a sandboxed frame and relays it to this app's own
// backend. The page token and cookie stay here; host approvals are shown outside the frame.
import { mountOrvletChatFrame } from "/sdk/chat-frame.js";

const token = document.querySelector('meta[name="page-token"]').content;
const headers = { "content-type": "application/json", "x-page-token": token };
const approvals = document.getElementById("approvals");

const transport = {
  async request(message) {
    const response = await fetch("/embed/rpc", { method: "POST", headers, body: JSON.stringify(message), credentials: "same-origin" });
    if (!response.ok) throw new Error(`relay failed: ${response.status}`);
    return response.json();
  },
  subscribe(onEvent) {
    const controller = new AbortController();
    void (async () => {
      const response = await fetch("/embed/events", { headers: { "x-page-token": token }, signal: controller.signal, credentials: "same-origin" });
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let index;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const line = block.split("\n").find((entry) => entry.startsWith("data: "));
          if (line) onEvent(JSON.parse(line.slice(6)));
        }
      }
    })().catch(() => undefined);
    return () => controller.abort();
  },
};

function showEmpty() {
  if (!approvals.querySelector(".approval")) approvals.replaceChildren(Object.assign(document.createElement("p"), { className: "empty", textContent: "No pending approvals." }));
}

function hostApproval({ approvalId, title, kind, input, options }) {
  approvals.querySelector(".empty")?.remove();
  const card = document.createElement("div");
  card.className = "approval";
  card.dataset.approvalId = approvalId;
  const head = document.createElement("strong");
  head.textContent = `${title || "Tool call"}${kind ? ` (${kind})` : ""}`;
  const pre = document.createElement("pre");
  pre.textContent = JSON.stringify(input, null, 2);
  const actions = document.createElement("div");
  actions.className = "actions";
  for (const option of options) {
    const button = document.createElement("button");
    button.textContent = option.name;
    button.dataset.optionKind = option.kind;
    if (option.kind === "allow_once") button.className = "primary";
    button.addEventListener("click", async () => {
      await fetch(`/host/approvals/${approvalId}`, { method: "POST", headers, body: JSON.stringify({ optionId: option.optionId }), credentials: "same-origin" });
      card.remove();
      showEmpty();
    });
    actions.append(button);
  }
  card.append(head, pre, actions);
  approvals.append(card);
}

mountOrvletChatFrame({
  container: document.getElementById("chat"),
  frameUrl: "/frame.html",
  transport,
  onHostEvent(event) {
    if (event.event === "host_approval") hostApproval(event.data);
    if (event.event === "host_approval_withdrawn") {
      approvals.querySelector(`[data-approval-id="${CSS.escape(event.data.approvalId)}"]`)?.remove();
      showEmpty();
    }
  },
});
