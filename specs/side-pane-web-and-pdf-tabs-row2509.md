# Web page and PDF tabs in the side pane (row 2509)

A web page (`browser` side-pane tab, `EmbeddedBrowserPane*`) and a PDF (`code-viewer` tab whose source type is
`pdf`, rendered by `previewPanePdfContent.tsx` / `components/ui/pdf-viewer.tsx`) are both tabs of the same
side pane, next to the conversation, with no window change. `openBrowserSidePane` and `openCodeViewerSidePane`
in `lib/workspaceSidePane.ts` add them; reopening the same PDF reuses its tab. No behaviour change was needed.

Executed: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneWebAndPdfTabsRow2509.test.ts` (1 pass).
Executed in the source Electron app: `lane.sh app w134 -- timeout 1200 node --import tsx tests/fixtures/side-panel-overview-files-row2507-2509-2517.mjs` opens `report.pdf` (rendered page canvas) and a loopback web page in **New page**; both are tabs of the same side pane at once, next to the conversation. Receipt:
the shared run's receipt at `docs/parity-workstreams/receipts/w123-20261102/row2507/receipt.json` (one fixture proves rows 2507, 2509 and 2517).
