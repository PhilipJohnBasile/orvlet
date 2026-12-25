import { ipcRenderer } from "electron";

const RECORDER_PORT_CHANNEL = "orvlet-browser-video-recorder:port";

// MessagePort cannot be passed through contextBridge; the dedicated preload only forwards the port that main directed it to send.
// The same trusted recorder document does not expose ipcRenderer or any general Electron capability.
ipcRenderer.once(RECORDER_PORT_CHANNEL, (event) => {
  const [port] = event.ports;
  if (port) window.postMessage(RECORDER_PORT_CHANNEL, "*", [port]);
});
