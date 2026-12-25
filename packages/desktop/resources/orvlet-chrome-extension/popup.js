const statusNode = document.getElementById("status");
const codeNode = document.getElementById("pairing-code");
const connectButton = document.getElementById("connect");
const disconnectButton = document.getElementById("disconnect");
const errorNode = document.getElementById("error");

function setError(value) {
  errorNode.textContent = value || "";
  errorNode.hidden = !value;
}

function render(status) {
  const connected = status.connected === true;
  statusNode.textContent = connected
    ? "Connected. Orvlet can control tabs it opens after your approval."
    : status.pairing
      ? "Connecting to Orvlet…"
      : "Not connected. Pair from Orvlet Settings when you want to use this profile.";
  codeNode.disabled = connected || status.pairing === true;
  connectButton.disabled = connected || status.pairing === true;
  disconnectButton.hidden = !connected;
}

async function refresh() {
  try {
    render(await chrome.runtime.sendMessage({ type: "status" }));
  } catch {
    statusNode.textContent = "Orvlet Browser Use is unavailable.";
  }
}

connectButton.addEventListener("click", async () => {
  setError("");
  connectButton.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: "pair", code: codeNode.value });
    if (result?.error) throw new Error(result.error);
    codeNode.value = "";
    render({ connected: result?.connected === true });
  } catch (error) {
    setError(error instanceof Error ? error.message : String(error));
    await refresh();
  }
});

disconnectButton.addEventListener("click", async () => {
  setError("");
  disconnectButton.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: "disconnect" });
  } catch (error) {
    setError(error instanceof Error ? error.message : String(error));
  }
  await refresh();
  disconnectButton.disabled = false;
});

document.getElementById("allow-tabs").addEventListener("click", async () => {
  setError("");
  try {
    const ok = await chrome.permissions.request({
      permissions: ["tabs", "scripting"],
      origins: ["<all_urls>"],
    });
    if (!ok) setError("Tab mentions stay off until you allow them.");
  } catch (error) {
    setError(error instanceof Error ? error.message : String(error));
  }
});

void refresh();
