# Linked places, place cards and itinerary selection

Parity row 1465. An answer can present validated places on a map drawn from their coordinates.
Selecting a place shows its details, an image strip and its attribution. Group filters, a map-size
toggle and a local itinerary with route legs complete the card. It is local-first: by default there
are no map tiles (see "Optional basemap"), and there is no routing service, booking or account, and
no network request from the card.

## Card

`places` is an `orvlet-ui` card type (specs/intelligent-answers.md, "Learning and domain cards"),
described by one Full-guidance line.

```json
{"id":"trip","type":"places","title":"Two days in Lisbon","groups":[{"id":"d1","label":"Day 1"}],"places":[{"id":"belem","name":"Belém Tower","lat":38.6916,"lon":-9.2160,"group":"d1","summary":"…","details":[{"label":"Hours","value":"10:00–18:30"}],"images":[{"path":"photos/belem.jpg","alt":"Belém Tower from the river","credit":"Photo: the user"}],"source":{"label":"Official site","reference":"https://…","checkedOn":"2026-10-01"},"offer":{"text":"Ticket €8","checkedOn":"2026-10-01"}}],"itinerary":["belem"]}
```

- **Validation**: 1–40 places with unique ids. Latitude must be −90…90 and longitude −180…180, both
  or neither. A place without coordinates is an explicit gap: it is listed as "not on the map (no
  coordinates)" and never placed or estimated. Up to 8 groups; a place's group must be listed. At most 6
  images per place, each a relative project path to a PNG, JPEG, WebP or GIF (no absolute path, `..`,
  backslash or URL). A source has a label, an optional link or note (shown as text, never fetched) and
  a check date. An `offer` (a quoted price or availability) is shown with its date as "as quoted …;
  not refreshed, no booking", and one checked more than 7 days ago adds "Quoted more than a week ago;
  it may be out of date." The starting itinerary names known places without repeats. Unknown keys
  are refused with their path.
- **Map**: the SVG projects every place with coordinates once (equirectangular, longitude scaled by
  the cosine of the mean latitude, fitted with padding, unwrapped across the antimeridian when that
  is shorter), so positions do not move when filtering. A note states that there are no map tiles and
  that legs are straight-line distances. **Larger map** / **Smaller map** changes only the map height.
- **Selection**: each point is a focusable button (`aria-pressed`). Click, Enter or Space selects that
  place only. Arrow Left/Right move focus between the visible points. The place list selects the same
  way. The details card shows the place's group, summary, details, quoted offer, images and source,
  and says when the selected place is hidden by the current filter or has no coordinates.
- **Group filter**: All or one group. The list and the active points follow it. The selection and the
  itinerary are kept: a selected or itinerary place outside the filter stays drawn faded and is not
  focusable.
- **Itinerary**: **Add to itinerary** / **Remove from itinerary** on the selected place, plus move
  earlier/later and remove in the itinerary list. The route polyline, the stop numbers on the map, the
  list and the legs all come from the same ordered itinerary. Each leg is a haversine distance in km,
  or "Distance unknown (missing coordinates)". The total is given only when every leg is known.
- **State**: selection, filter, map size and itinerary live in the answer interaction store (scoped to
  the answer, kept through streaming, completion, collapse and virtualized rows). They are re-validated
  against the record on every read. They are not persisted across restarts.

## Images

Images are files in the local project, read by the Local Host's learning service
(`readProjectImage({ workspacePath, workspaceIdentity?, path })`). The path must resolve, after
symlinks, inside the project's real path, to a regular file of at most 2 MiB whose bytes are a PNG,
JPEG, GIF or WebP image. The result is returned as a data URL. A missing, invalid or out-of-project
file, a remote project, or no Host shows "Image unavailable: <alt>" with the credit. No image is ever
loaded from a URL.

## Acceptance

- Model and card tests: validation and refusals with paths; the projection (fit, a single point,
  antimeridian); haversine legs and unknown legs; itinerary toggle and move. In the real answer block:
  mouse and keyboard selection showing the matching card only, the filter keeping selection and
  itinerary, map expansion keeping state, add/remove updating route, list, stop numbers and legs, the
  missing-coordinate gap, images loaded through the service and the unavailable fallback, and no fetch.
- Host tests: image reads inside the project, refusal of traversal, absolute paths, links out, non-images
  and large files.
- Real Electron (isolated profile, scripted loopback model, an image written by the fixture): stream
  the card, select by click and keyboard, filter, expand and collapse, edit the itinerary, check the
  route and legs, the loaded image and a missing image's fallback, and that controls make no model request.

The scripted model makes no claim about model-authored map quality. Remote images and routing are
out of scope; the card states this instead of depending on them.

## Optional basemap

The schematic stays the default. A user may choose a local MBTiles/PMTiles tile pack or a consented
tile URL in Settings → Appearance → Places map background; a card then offers **Show map
background**, which draws the same points and route over those tiles with their attribution. There
is no default tile host and no routing service. See `specs/places-basemap.md`.
