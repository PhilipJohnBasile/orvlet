import assert from "node:assert/strict";
import test from "node:test";
import {
  isSidePanePopoutWindowRequest,
  SIDE_PANE_POPOUT_WINDOW_NAME_PREFIX,
  SIDE_PANE_POPOUT_WINDOW_OPTIONS,
} from "../packages/desktop/src/main/sidePanePopoutWindowPolicy.row1390.ts";

test("side-pane pop-out admits only a named about:blank child", () => {
  assert.equal(
    isSidePanePopoutWindowRequest({
      url: "about:blank",
      frameName: `${SIDE_PANE_POPOUT_WINDOW_NAME_PREFIX}2fc2eb59-95b4-4b27-9654-bb49b4d63e8e`,
    }),
    true,
  );
  assert.equal(
    isSidePanePopoutWindowRequest({
      url: "https://example.com",
      frameName: `${SIDE_PANE_POPOUT_WINDOW_NAME_PREFIX}2fc2eb59-95b4-4b27-9654-bb49b4d63e8e`,
    }),
    false,
  );
  assert.equal(isSidePanePopoutWindowRequest({ url: "about:blank", frameName: "_blank" }), false);
  assert.equal(
    isSidePanePopoutWindowRequest({
      url: "about:blank",
      frameName: `${SIDE_PANE_POPOUT_WINDOW_NAME_PREFIX}not-a-uuid`,
    }),
    false,
  );
});

test("native pop-out dimensions are bounded and resizable", () => {
  assert.equal(SIDE_PANE_POPOUT_WINDOW_OPTIONS.width, 960);
  assert.equal(SIDE_PANE_POPOUT_WINDOW_OPTIONS.height, 760);
  assert.equal(SIDE_PANE_POPOUT_WINDOW_OPTIONS.minWidth, 560);
  assert.equal(SIDE_PANE_POPOUT_WINDOW_OPTIONS.minHeight, 380);
  assert.equal(SIDE_PANE_POPOUT_WINDOW_OPTIONS.resizable, true);
});
