import { ipcRenderer } from "electron";
import {
  LIVE_ARTIFACT_BRIDGE_CHANNEL,
  relayLiveArtifactHostMessage,
  relayLiveArtifactPageMessage,
} from "@orvlet/shared/live-artifacts";

/**
 * Live artifact bridge (specs/live-artifacts.md). Main attaches this preload only to `live-`
 * artifact hosts. It exposes nothing to the page. In its isolated world it forwards bridge requests
 * the page posts to its own window to the embedding Orvlet renderer, which validates them again and
 * decides everything, and posts the renderer's responses back to the page. Everything else is
 * dropped.
 */

window.addEventListener("message", (event) => {
  const json = relayLiveArtifactPageMessage({ fromOwnWindow: event.source === window, data: event.data });
  if (json !== null) ipcRenderer.sendToHost(LIVE_ARTIFACT_BRIDGE_CHANNEL, json);
});

ipcRenderer.on(LIVE_ARTIFACT_BRIDGE_CHANNEL, (_event, json: unknown) => {
  const message = relayLiveArtifactHostMessage(json);
  if (message !== null) window.postMessage(message, "*");
});
