# Dock icon choice

## Goal

The user can change the Orvlet icon shown in the Dock: the default dark icon, a light one, four
colored ones, or an image of their own. Reference: Codex's "Toys" menu with app icon choices. The
change is local, needs no download and no macOS permission.

## Behavior

- **Where:** Settings → General → **Dock icon** (desktop, macOS). Options: Default (dark), Light,
  Blue, Green, Purple, Orange, Custom image…. Choosing Custom image opens a file dialog (PNG, JPEG or
  ICNS); **Choose another image…** replaces it later.
- **Setting:** `AppSettings.dockIcon` (`default`, `light`, `blue`, `green`, `purple`, `orange`,
  `custom`; absent means default; an unknown stored value reads as absent and is kept on disk only
  until the next settings write, like any invalid value of this schema).
- **Main owns applying it** (`packages/desktop/src/main/desktopDockIcon.ts`): at startup, after the
  first window and its Local Host started (where the bundled icon was applied before), and whenever
  the renderer syncs a settings patch with `dockIcon`. It calls `app.dock.setIcon`.
  - Colored styles are computed from the bundled `icon.png`: each pixel is re-painted between the new
    tile and mark colors by where its brightness lies between the source tile (#0C0D10) and mark
    (#F5F6F8) colors, keeping alpha (pure `recolorDockIconBitmap`, `@orvlet/shared/dock-icon`).
  - Custom: the picked file is checked (a regular file, at most 10 MB, decodable by `nativeImage`),
    scaled to at most 1024 px on its longer side and stored as
    `{userData}/dock-icon/custom.png` (0600). The picked file is not referenced afterwards. A missing
    or unreadable stored image falls back to the default icon.
- **Scope:** only the running app's Dock tile changes. The app icon in Finder, Launchpad and the
  app switcher before launch keep the bundled icon (changing the bundle would break its signature).
- IPC: `orvlet:dock-icon-choose-custom` (invoke; Main shows the dialog, validates and copies); the
  setting itself travels through the normal settings update and `syncAppSettings`.

## Verification

- `tests/dock-icon.test.ts`: recoloring (tile and mark pixels map to the palette, transparent stays
  transparent, anti-aliased edges interpolate), style resolution and application with a fake Dock
  (default, colored, custom present and missing, no Dock), custom image storage (too large, not an
  image, scaled, stored 0600), and the settings schema (unknown value dropped).
- Owner check: in a packaged build, pick each style and a custom image; the Dock tile changes and
  the choice survives a restart.
