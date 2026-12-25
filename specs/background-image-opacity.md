# App background image with contrast-safe opacity (row 2433)

Status: implemented in the desktop app and proven by a real Electron run (2026-11-02). The user
chooses a local image in Settings → Appearance → Background image, sets its opacity, and the choice
persists locally.

The image is referenced by local path and never uploaded. Only the path and the requested opacity
are stored in the appearance preferences.

## Choosing and drawing

- The **Choose image** button opens the native file panel through `IPlatformService.selectFile`.
  Only `.png`, `.jpg`, `.jpeg`, `.webp` and `.gif` are accepted, and the file must be 24 MiB or less.
- The Local Host's file service reads the bytes (`readBinaryPreview`). The renderer decodes them with
  `createImageBitmap`, samples a 64-pixel-wide copy, and keeps the darkest and the brightest pixel.
- The app-wide layer (`useAppBackgroundSync`) reads the same file after settings arrive, creates a
  blob URL for this window only, and paints it as a fixed layer behind `#root`. The main surfaces
  keep 12% of their background transparent so the image shows through; cards, popovers and menus keep
  their own backgrounds.
- When no custom `backgroundImage` is set (`html:not([data-app-background="image"])`) and increased contrast (`data-contrast="more"`) is not active, `[data-workspace-shell="true"]::before` renders the active theme's bundled scalable panoramic SVG backdrop (`packages/ui/src/assets/backgrounds/themes/<id>-{light,dark}.svg`, `3200×1200` viewBox, pure vector geometry). Clean (the default) and custom themes that fall back to it draw none: `syncThemeStageBackdrop` sets `--theme-stage-backdrop: none` and the CSS fallback is `none`, so the default first screen is a flat canvas. In the default Solid surface style (`data-surface-style` unset or `"solid"`), the panoramic backdrop is showcased on the unobstructed Draft greeting stage (`[data-v4-draft-cosmic-stage="true"]`) and StartupShell, while active chats, Settings, Models, and full-page Tools paint opaque `--color-background` and the sidebar paints opaque `--color-sidebar` so all operational text clears WCAG AAA contrast with zero wave bleed. Selecting the optional Glass surface style (`data-surface-style="glass"`) enables translucent veils and frosted-glass sidebar/chrome refraction across operational views (disabled in `high-contrast` and `data-contrast="more"`). Choosing a custom image replaces the SVG backdrop; removing the custom image clears `data-app-background` and returns immediately to the theme's built-in SVG backdrop.

## Contrast rule

Text must keep at least WCAG AA 4.5:1 (`LEGIBILITY_AA`) against the composited background. The
composite of an image pixel `p` at opacity `o` over the theme surface `s` is `o*p + (1-o)*s`. The
image is summarised by its darkest and brightest sampled pixels; the worst case for the current text
colour is whichever of the two is closer in luminance to the text.
`clampBackgroundOpacity()` (`packages/shared/src/background-image-contrast.ts`) returns the largest
opacity <= the requested one that still meets the threshold (0 always meets it when the theme itself
does). The settings control shows the applied value and says when it was lowered; the slider stores
the user's requested value so raising it later re-clamps rather than silently lowering the stored
preference.

The main surfaces are slightly translucent (88% of the theme background) when an image is shown.
That only makes the image less visible than the clamp assumes, so the computed contrast remains a
lower bound.

## Constraints

No network access, no telemetry. The blob URL is per window and is revoked when the background is
removed or the window closes. English UI strings. Clearing the image restores the theme background.

## Verification

- `packages/shared/test/appearance-background.row2433.test.ts`: normalization and contrast clamp.
- `packages/ui/test/appBackground.row2433.test.ts`: pixel sampling, theme colors, clamp, layer state.
- `tests/fixtures/background-image-real-app.row2433.mjs`: real Electron run — choose a white image,
  see it drawn at the clamped opacity with at least 4.5:1 text contrast, restart and see it again,
  move the slider to 5% and back to 100%, then remove it and see the stored preference cleared.

### Executed

- `tsx --test packages/ui/test/appBackground.row2433.test.ts` — 6 pass (2026-11-02).
- `tsx --test packages/shared/test/appearance-background.row2433.test.ts` — 3 pass (2026-11-02).
- `pnpm lint`, `pnpm architecture:check`, `pnpm check:english` — see the lane gates.
- Real Electron fixture: see `docs/parity-workstreams/receipts/w111-20261030/2433/README.md`.

### Not run

- No Windows or Linux desktop run; the file panel and the CSS layer use the shared desktop path.
- No test with an animated GIF; the first frame is sampled and drawn, which is the documented limit.
