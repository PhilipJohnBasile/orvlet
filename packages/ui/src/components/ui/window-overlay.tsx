// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ComponentProps } from "react";
import { createPortal } from "react-dom";
import { useOverlayPortalContainer } from "./overlay-portal-container.js";

/**
 * A window-covering layer (a game editor or player, a full-screen viewer) rendered into the document body, or the
 * pop-out window's body, instead of where the component sits in the tree. A side pane is a CSS container
 * (`@container`, `container-type`), and an element with container-type has layout containment: it becomes the
 * containing block for `position: fixed` descendants, so a `fixed inset-0` layer rendered inside the pane covers only
 * the pane and the conversation column paints over it. Portalling keeps React context and events and restores
 * viewport coverage. Pass the layer's own classes (normally `fixed inset-0 z-50 ...`).
 */
export function WindowOverlay({ children, ...props }: ComponentProps<"div">) {
  const container = useOverlayPortalContainer();
  const target = container ?? (typeof document === "undefined" ? undefined : document.body);
  if (!target) return null;
  return createPortal(<div {...props}>{children}</div>, target);
}
