# Keyboard shortcut layout resolution

The renderer may load a keyboard layout snapshot and refresh it on layout change or window focus when the platform exposes
the Keyboard Map API. Matching accepts an injected snapshot for deterministic callers.
The logical event key and the mapped key both count. A mapped Latin key takes precedence
over the US physical-code fallback, which remains available for missing or non-Latin mappings.
Unavailable or denied layout access leaves the existing fallback in place.

## Default-key yielding on upgrades (row 3318)

- **Single physical-key canonicalization (`canonicalShortcutBindingKey`):** `packages/ui/src/shortcuts/bindings.ts`
  owns physical-key canonicalization (platform-aware `CmdOrCtrl`, explicit `Ctrl`, `AltGr`, `Alt`,
  `Shift`, and normalized key name) and shares it with `packages/ui/src/shortcuts/conflicts.ts`.
- **Pure-derivation yielding (`resolveEffectiveShortcutBindings`):** Effective shortcut resolution
  remains a pure derivation over `SHORTCUT_COMMANDS` and user overrides without mutating
  `settings.json`:
  - Commands with valid explicit user overrides (including explicit `[]` meaning unassigned) keep
    their overrides verbatim.
  - Commands with all-invalid override entries fall back to defaults and do not act as explicit
    overrides.
  - Un-overridden `window`-channel commands automatically drop any default binding physically
    equivalent (via cross-platform `CmdOrCtrl` canonicalization) to an explicit override on another
    command in the same `scope` (`global` or `composer`), or to an active global `leaderKey` chord
    prefix when supplied. When that override or leader prefix is later removed, the yielded default
    returns automatically.
  - `menu`-channel commands do not yield defaults, staying aligned with Main's menu accelerator
    resolution.
- **Preserved Orvlet invariants:** `F6`, `CmdOrCtrl+F6`, `CmdOrCtrl+Shift+F6`, `CmdOrCtrl+p`,
  canonical macOS `CmdOrCtrl+m` menu reservation, `Tab`/`Escape` global reservations,
  `skipInEditable` own-default allowance, and the leader-key chord prefix layer
  (`packages/ui/src/shortcuts/leaderKey.ts`) remain intact.
- **Verification:** `packages/ui/test/fileLinksSelectionAndShortcuts.rows3317-3318.test.tsx`,
  `packages/ui/test/shortcutDefaultUniqueness.test.ts`.
