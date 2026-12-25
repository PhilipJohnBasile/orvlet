import type { DownloadableFontId } from "@orvlet/shared/open-weight-fonts";

export const FONT_DOWNLOADS: Record<
  DownloadableFontId,
  { url: string; sha256: string; bytes: number; weight: string }
> = {
  "commit-mono": {
    url: "https://cdn.jsdelivr.net/npm/@fontsource/commit-mono@5.3.0/files/commit-mono-latin-400-normal.woff2",
    sha256: "86132abb57fc615f2ab900cde4cd9d5796e9791daf1f85d79fc933aa50b3b15c",
    bytes: 48128,
    weight: "400",
  },
  "maple-mono": {
    url: "https://cdn.jsdelivr.net/npm/@fontsource/maple-mono@5.3.0/files/maple-mono-latin-400-normal.woff2",
    sha256: "0f900ecac7020d4251bd5b7c963570d998f3dc1cd195e468f7c9d9902e5556a1",
    bytes: 74088,
    weight: "400",
  },
  "intel-one-mono": {
    url: "https://cdn.jsdelivr.net/npm/@fontsource/intel-one-mono@5.3.0/files/intel-one-mono-latin-400-normal.woff2",
    sha256: "974971a1d9ff2370ec919acf3e7970649c09138fdf501d394a9a7eea0fe28936",
    bytes: 15764,
    weight: "400",
  },
  "victor-mono": {
    url: "https://cdn.jsdelivr.net/npm/@fontsource-variable/victor-mono@5.3.0/files/victor-mono-latin-wght-normal.woff2",
    sha256: "a3bf150f107ecf305583fc09f629f1b9e94268e07cb66c2718385be6b5215f57",
    bytes: 23496,
    weight: "100 700",
  },
  "cascadia-code": {
    url: "https://cdn.jsdelivr.net/npm/@fontsource-variable/cascadia-code@5.3.0/files/cascadia-code-latin-wght-normal.woff2",
    sha256: "a3018c0c6b4ed21b123349cc6c8d4d35d32cb11f91fe5e960aa4886eb27a9209",
    bytes: 48600,
    weight: "200 700",
  },
  "source-code-pro": {
    url: "https://cdn.jsdelivr.net/npm/@fontsource-variable/source-code-pro@5.3.1/files/source-code-pro-latin-wght-normal.woff2",
    sha256: "8b774aaa5137a38ef40f4ac9d36db9a5eee152b2f66589dfdc82ff007fc87135",
    bytes: 22044,
    weight: "200 900",
  },
  iosevka: {
    url: "https://cdn.jsdelivr.net/npm/@fontsource/iosevka@5.3.0/files/iosevka-latin-400-normal.woff2",
    sha256: "edd37efeaa39d005a13b7e1770f42a474cfd7dc22e4b7091c5783cec9dcdc794",
    bytes: 984084,
    weight: "400",
  },
  "ibm-plex-sans": {
    url: "https://cdn.jsdelivr.net/npm/@fontsource-variable/ibm-plex-sans@5.3.0/files/ibm-plex-sans-latin-wght-normal.woff2",
    sha256: "e2291e842cf5af167122a22881a740c7f2dda7716f1e8cd76680264f4a859470",
    bytes: 45712,
    weight: "100 700",
  },
};
