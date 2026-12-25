// The remote tab bridge lives with the shared core so the desktop remote-control host uses the same one
// (specs/environment-browser-tabs.md, rows 3028 and 3055).
export {
  RemoteTabBridge,
  MUTE_AUDIO_ARG,
  type BridgeEvent,
  type BridgePage,
  type RemoteTabBridgeOptions,
} from "@orvlet/shared/remote-tab-bridge";
