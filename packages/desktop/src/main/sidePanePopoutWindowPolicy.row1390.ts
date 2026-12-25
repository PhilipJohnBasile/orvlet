/** Bounded native-window policy for renderer-owned side-pane pop-outs (v153 row 1390). */
export const SIDE_PANE_POPOUT_WINDOW_NAME_PREFIX = "orvlet-side-pane-popout-";

const SIDE_PANE_POPOUT_WINDOW_NAME =
  /^orvlet-side-pane-popout-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const SIDE_PANE_POPOUT_WINDOW_OPTIONS = {
  width: 960,
  height: 760,
  minWidth: 560,
  minHeight: 380,
  resizable: true,
  fullscreenable: true,
  autoHideMenuBar: true,
} as const;

/** Only the named blank child created by the app's side-pane action is admitted. */
export function isSidePanePopoutWindowRequest(details: {
  url: string;
  frameName: string;
}): boolean {
  return details.url === "about:blank" && SIDE_PANE_POPOUT_WINDOW_NAME.test(details.frameName);
}
