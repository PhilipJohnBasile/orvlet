# ImageSearch tool (row 2382)

A model, including one served by a user-added provider or a local model, can search for images
through the backend the user chose in **Settings → Web search**, under the normal tool permission
rules.

## Backends

- **SearXNG** (`baseUrl`): `GET <baseUrl>/search?q=<query>&format=json&categories=images`. A
  self-hosted instance may be on this Mac or the local network, so it is not forced through public
  egress. The instance must enable the JSON format.
- **Brave Search** (`apiKey`): `GET https://api.search.brave.com/res/v1/images/search?q=<query>&count=<n>`
  with public egress and the key only in the `X-Subscription-Token` header.

Every other backend refuses before any request with a sentence naming the supported two. One
request per call, no retries, a 15-second timeout, at most 2 MB, and no redirects (`redirect:
manual`). The network request is reported through the same `net_…` status events as WebSearch.

## Results

Each result is `{ title?, pageUrl, imageUrl, thumbnailUrl?, source? }`. Only `http:`/`https:` URLs
are kept, results are deduplicated by `imageUrl`, and the requested count (1–10, default 6) caps the
list. The model-visible text lists the title, page URL and image URL for each result; it never
claims to have inspected the pixels.

## Exposure and approvals

`ImageSearch` is offered only when the runtime's web-search preference names SearXNG or Brave
(`isImageSearchOffered`), and never to a phone-local conversation. It is a read-only network tool
(`permission: "websearch"`, `needsApproval: false`), listed in the Compact tool set, the read-only
tool sets, the approval reviewer's network tools, the outbound-secret scan, and the untrusted
content lists. The tool contract lives in `@orvlet/contracts` (`IMAGE_SEARCH_TOOL_CONTRACT`), the
handler in `apps/orvlet-cli/packages/core/src/tool/handlers/imagesearch.ts`, and the backend client
in `imagesearch-backends.ts`.

## Verification

- `apps/orvlet-cli/packages/core/test/imagesearch.row2382.test.ts`: both backends' requests and
  parsing, deduplication, URL scheme filtering, the unsupported-backend refusal, HTTP errors and a
  missing key.
- `tests/fixtures/image-chart-tools.row2382.mjs` (real Electron, disposable profile, scripted
  loopback model, a local mock SearXNG): a custom-provider model calls ImageSearch and receives the
  mock instance's images, then calls Chart and the file appears in the workspace after the normal
  Edit approval.
