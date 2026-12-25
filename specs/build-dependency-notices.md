# Build dependency notices

The distribution inventory owns the record of third-party material emitted by the build. A package used only to generate code or compile CSS belongs in development dependencies. Moving it out of the runtime dependency graph must not remove the license of source material copied into the application.

For `shadcn@4.1.1`, the application imports only `shadcn/tailwind.css`. Tailwind processes that stylesheet during the UI build; the shadcn CLI and its MSW dependencies are not application runtime modules. Keep shadcn in development dependencies and retain the exact stylesheet as an input in `third-party/copied-components.json`, together with the original license from the versioned npm archive. The original copied UI components retain their existing, separate provenance record.

The notices generator must continue to hash the installed stylesheet and verify the stored original license. A later stylesheet or package version change requires a new archive verification and regenerated notices. Do not treat this classification change as resolution of missing upstream license material for the CLI's development dependencies: those limitations remain documented in `third-party/README.md`.

Validation requires agreement between the installed and locked production dependency graphs, a successful UI/desktop build with the stylesheet present, and regenerated notices that include the stylesheet's MIT license. The strict license gate continues to reject unrelated unresolved material.

## Attribution requests recorded beside the engine inventory (row 2136)

`third-party/orvlet-engine/sources.json` may carry `attributionNotes` for upstream projects whose
NOTICE asks for a credit that is not an added licence condition. The engine build writes each note
into `THIRD-PARTY-NOTICES.txt` and copies it into `SOURCES.json`, so the request travels with the
binary without being misrepresented as an enforceable term.

MTPLX (`https://github.com/youssofal/mtplx`, Apache-2.0) asks for “Powered by MTPLX by Youssof
Altoukhi” in public products and benchmarks. No MTPLX code is imported, copied, vendored or linked;
any future reuse requires that visible credit, MTPLX's LICENSE and NOTICE, and a copied-components
entry for each file. `tests/engine-mtplx-attribution-row2136.test.ts` checks the note, the build
wiring and the absence of MTPLX code outside the note.
