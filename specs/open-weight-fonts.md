# Open-weight fonts

## Goal

Settings → Appearance → Interface → Fonts and colors provides an offline type specimen gallery and
a local font library. The default interface remains System sans at 14 px. Previously saved font
identifiers keep their meaning.

## Catalog and selection

- JetBrains Mono, IBM Plex Mono, Space Mono, Geist Mono, Fira Code, Space Grotesk and Inter ship as
  Latin WOFF2. Use variable weights where the family supplies them and static weights otherwise.
- The installable catalog includes Commit Mono, Maple Mono, Intel One Mono, Victor Mono,
  Cascadia Code, Source Code Pro, Iosevka and IBM Plex Sans. Available entries show local
  specimen subsets of the same typefaces. Bundled and installed entries render their selectable face.
  The license, category, availability and applicable selection action appear beside each specimen.
- Interface and code choices persist through the existing appearance setting. Imported font choices
  use a content-derived identifier, never a name or path. An unavailable selection falls back to
  its existing platform stack. Removing or reinstalling a font preserves the saved identifier.
- Interface uses the `--font-sans` stack. Code, editors, code blocks and model identifiers use the
  `--font-mono` stack. Terminal inherits a selected code face unless it has an explicit terminal
  preference. Live terminals wait for the current font before remeasuring and fitting. Existing
  size preferences and system fallbacks apply independently. Display detail can disable ligatures
  for code text in the interface. Terminal glyph shaping follows the terminal renderer.
- Web can use bundled faces. Desktop owns native import, install, removal and Finder reveal.

## Local library

Electron Main owns the local library at `~/.orvlet/fonts/`. The preload and desktop platform
adapter expose typed operations by catalog ID or content ID. The renderer registers returned bytes
under generated family aliases with `FontFace`. On launch and after mutation notifications,
renderers reconcile against the local library. A stale read or load cannot republish a removed face.
The library never follows the active workspace or remote environment.

- Install is the only network operation. It reads a version-pinned HTTPS asset from the published
  Fontsource distribution, rejects redirects, bounds transfer size and time, and checks SHA-256
  before admission. There is no catalog polling, retry or telemetry.
- Import font file opens a native picker for a single WOFF2, TTF or OTF face. The user supplies a
  font they have permission to use under OFL-1.1 or Apache-2.0. Main checks format and size; Chromium's font sanitizer must
  accept an import before it is committed. No arbitrary filesystem path is accepted over IPC.
- Main serializes mutations, uses atomic publication, checks the content digest on reads, and
  validates IPC input against the catalog and local ID schema. Files and operations are bounded.
  Cancelled or failed installs and imports leave the library unchanged. Duplicate imports reuse
  the existing file. Removal applies to the app-managed copy.
- Show fonts folder opens Finder. Show in Finder reveals an individual imported copy. The user
  can copy a stored TTF or OTF from Finder for installation in macOS Font Book. Browser WOFF2
  assets remain usable inside Orvlet.

## Acceptance

1. Bundled families render from packaged assets with networking unavailable.
2. Optional faces install only on request and remain usable after an offline restart.
3. Valid imports are immediately selectable. Cancels, invalid files and integrity failures leave
   local state unchanged. Removal updates open windows and unavailable choices fall back.
4. Legacy preferences, default interface typography and existing appearance behavior keep their
   coverage. Source and targeted checks are recorded separately from packaged Electron evidence.
