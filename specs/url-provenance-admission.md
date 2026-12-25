# Exact-destination provenance before automatic web requests

Parity row 1495 ("Exact-destination provenance before automatic web fetches"): gate model-proposed
navigation, redirects and remote image loads using exact URL provenance and the existing approval
rules, including path and query data. A model that read private data can try to send it out by
building an address (`https://site/?d=<secret>`, a secret encoded in the path, a subdomain) and
having Orvlet request it automatically. A trusted domain alone does not stop that: any server on an
allowed host learns the whole address. Orvlet therefore asks before any automatic request whose
**exact** address the model built, and it decides locally: no address is sent to any service to
classify it.

## Provenance

An address has provenance in a task when exactly that address (scheme, host, port, path and query;
the host compared without case, the default port ignored, nothing decoded, so an encoded variant is a
different address) appeared before in text the model did not write. WebFetch ignores the fragment
(`#…`), because a fetch never sends it. Browser Use navigation compares the fragment too, because the
browser hands it to the page's scripts: `https://docs.example.test/start#<data>` has no provenance
from `https://docs.example.test/start`. The sources are:

| Source | Counts for addresses | Counts for search words |
| --- | --- | --- |
| The user's own turn input (not a model-only, background, subagent-result, workflow or other synthetic input) | yes | yes |
| A WebFetch or WebSearch result (public content) | yes | yes |
| A Read, Grep or Glob result (this computer's files), until a tool that could write files runs in the task (see below) | yes | no (local files hold private data) |
| The user's exact approval of that address in this task (Allow once) | yes | — |
| Assistant text, tool inputs, command/code/connector results | **no** | **no** |

- A tool result cannot give provenance to an address the model wrote first (in its text or in any
  tool input): a file written and read back, or a command echoing its input, does not launder it.
- A command can also **assemble or decode** an address that never appears whole in any tool input
  (`printf '%s%s' 'https://host/c?d=' '<secret>' > f`, `echo <base64> | base64 -d > f`) and a Read
  of the file would then show it. So once any tool that could create or change files is scheduled
  in a task, or in any task of its lineage (the parent, its subagents and workflow children share
  the file system), Read, Grep and Glob results give **no further address provenance** in that
  lineage. Only `Read`, `Grep`, `Glob`, `WebFetch`, `WebSearch`, `TodoRead`, `TodoWrite`, `CronList`
  and `ScratchpadRead` count as non-writing; every other tool (Bash, Write, Edit, Browser Use, MCP
  and connector tools, subagents, unknown tools) ends local provenance, even when it is denied
  (fail closed). Addresses read before that point keep their provenance. The record of such
  lineages is kept apart from the per-task store (up to 100,000 lineages), so evicting a task's
  provenance does not forget it. The cost: in a task that has run a command or edited a file, a link
  read from a project file asks before WebFetch or Browser Use opens it.
- A subagent or workflow child's own task input is written by its parent's model, so it is model
  text; the parent task's sources also count for the child.
- Provenance lives in the agent process's memory per task (at most 5,000 addresses, 20,000 words, 64
  tasks). It is not persisted: after a restart or resume an address asks again (fail closed). A
  resumed task (its `SessionResumed` event) is also treated as a lineage in which a writing tool
  ran, because this process cannot know what its earlier runs wrote: a Read, Grep or Glob result in
  a resumed task gives no address provenance, so an address a command assembled into a file before
  the restart asks when the resumed task reads and fetches it. The cost: a link read from a project
  file asks in a resumed task.
- Code: `core/src/tool/url-provenance.ts` (rules and store), `core/src/tool/url-provenance-words.ts`
  (normalization, word shape, pieces and invisible characters), `core/src/runtime/methods/url-provenance-recording.ts`
  (fed from every stored session event), `core/src/tool/executor/url-provenance-permission.ts` (admission).

## Admission

In the permission flow (`tool/executor/permission-flow.ts`), after modes, rules, preapprovals, site
grants and PreToolUse hooks have decided, and in **every mode including Full access**:

- **WebFetch**: an address without provenance asks.
- **Browser Use** (`mcp__node_repl__js`), even under a per-site grant:
  - a step whose literal navigation addresses (`goto`, `navigate`, `open`, `new`, including
    `browser.tabs.new(url)`) include one without provenance asks; the comparison includes the
    fragment, so a fragment the user, a web result or an approval did not give asks;
  - a step the cell analyzer cannot prove (an address built by concatenation or a template, a script
    run in the page with `evaluate`, a direct `fetch`, or anything else outside the analyzable
    browser API) asks: Orvlet cannot know where it sends data, so it fails closed. A cell that also
    fails the private-state path proof is refused outright before this check (specs/tool-approvals.md,
    "Orvlet's private state");
  - a step that types, fills, selects, presses keys or answers (`fill`, `type`, `selectOption`,
    `press`, `keypress`, a dialog's `accept`, including the string fields of option objects such as
    `cua.type({ text })`, `dom_cua.type({ text })`, `selectOption({ label })` and
    `keypress({ keys })`) a value it computes asks, and a literal value asks unless it appears, as
    whole words, in the user's own messages or task input in this task (or its parent task). Web
    and file content do not count, since a model can copy private data it read into a page form.
    A key press counts as the character it types (`press("a")`, `press("Shift+A")`, `KeyA`,
    `Digit4`); named keys that type no character (Enter, Tab, Escape, arrows, Backspace, Space,
    function keys) and shortcuts with Control or Meta enter nothing, except a paste: Control or Meta
    with V (`Meta+V`, `Control+Shift+V`, `keypress({ keys: ["META", "V"] })`) and Shift+Insert
    enter the clipboard, which a command could have filled with anything, so a step that pastes asks
    like a computed value. A single value of one or two
    characters is not checked on its own, but such short values are joined in order, within a step
    and across steps until the user next writes, and the joined text must appear in the user's own
    text once it is longer than two characters, so a value typed a key or a 2-character chunk at a
    time is checked whole. An allowed value (or joined run) is recorded so the same exact text runs
    without asking again in this task.
- **WebSearch**: before any word rule runs, the query is NFKC-normalized (fullwidth and other
  compatibility letters become plain letters, so `ＤＨＧＪ ＦＫＥＡ` is judged as `DHGJ FKEA`) and
  invisible format characters (Unicode category Cf: zero-width space, joiner and non-joiner, word
  joiner, soft hyphen, direction marks, tag characters) are removed, so chunks glued by a zero-width
  character are judged as the one word they are (`dhgj<ZWSP>fkea<ZWSP>pbmo<ZWSP>cnil` is
  `dhgjfkeapbmocnil`). The invisible joiners and fillers outside category Cf are removed and asked
  about the same way: the combining grapheme joiner, Mongolian vowel separators, Hangul fillers,
  Khmer inherent marks and the braille blank. Each belongs to one script's orthography (Khmer
  marks between Khmer letters, fillers inside Hangul text, the blank between braille cells) and
  does not ask there, provided the whole span holding it carries no Latin letter and no ASCII
  digit — wrapping a joiner in two foreign letters between Latin chunks or digit groups does not
  exempt it. Between letters of any other script it asks, and the combining grapheme joiner,
  which has no ordinary search-text use, always asks. User and web text are
  normalized the same way. A query that carries invisible characters asks on its own, because they
  can carry bits the word rules never see; the exceptions are a zero-width joiner inside an emoji
  sequence, a zero-width joiner or non-joiner inside a word of a non-Latin script (Persian, Indic),
  and an emoji or text presentation selector after a symbol.
  Other variation selectors ask too. A query whose data-like words (8+ characters mixing letters and digits, long
  hexadecimal or base64 runs, e-mail addresses, file paths) did not appear in user text or web
  results asks; ordinary words never ask. A value split into short pieces is checked joined: the
  query's code-like short words (7 characters or fewer, only base64 or hex characters, with a
  digit, a lower-to-upper case change or one of `+ / = _`, such as `c2Vjcm`, `6f72`, `sk-ab12`)
  that the user did not write themselves are joined in order, and the query asks when two or more
  of them together form a data-like word (`cats c2Vjcm V0LXRv a2VuLT Q0`, `cats 7368 6f72 7465 6e`,
  `cats 4111 1111 1111 1111`). Plain numbers that join to a short digit run (`2026 10 11`,
  `rtx 4090 vs 3080`) do not ask, but digit groups joining to 12 or more digits ask
  (`5500 0055 5559`, `3782 822463 10005`, `order 5500 and 0055 and 5559 status`,
  `6011 2398-7745.02`); date-shaped groups (`2026-10-17`, `17.10.2026`) do not count. The
  fragment rules also split at the joins a value can be spelled with (`dhgj:fkea:pbmo:cnil`,
  `d/h/g/j/f/k/e/a`, `ab+cd~ef#gh&ij`, `cor=rect@horse`, `vio%let$ham*mer`): for those rules any
  punctuation other than `- . _ '` separates pieces the way whitespace does, while whole-word
  rules keep the narrower separators (`.` and `-` stay inside words). A bare run of 12 or more
  digits is data-like, and digits written in separator groups with any single punctuation
  separator (`4111-1111-1111-1111`, `4111.1111.1111.1111`, `5500+0055+5559`, `6011%2398%7745%02`)
  are one data-like word when their digits together are 12 or more; the credential-shape check
  also runs on the separator-stripped digits. Shorter groupings (phone numbers, dates) stay
  ordinary.
  Word-shaped pieces joined by such punctuation are checked joined too, even though each piece
  looks like an ordinary word: one word whose letters total 16 or more once the joins are removed
  (`cor:rect/horse+bat~tery#stap&le`) is data-like, and four or more letter pieces from
  join-carrying words the user did not write, joining to 16 or more letters, ask
  (`cor:rect horse:bat tery:staple`). A plain sentence has no such joins and is never joined. Web results do not give short pieces provenance, since a hostile
  page can list every short piece; a model query that combines two codes it read on the web
  (`ipv6 vs ipv4` when the user did not write them) therefore asks.
  Letter-only encodings count as data-like too. A letter-only word of 8+ letters (ignoring
  `- . _ '`) is data-like when it has 16 or more letters (`correcthorsebatterystaple`), is all upper
  case (`CORRECTHORSE`), or is not shaped like an English word (`dhgjfkeapbmocnilkjhg`): it lacks a
  vowel (`y` counts), has a run of 5 consonants, has fewer than one vowel in 5 letters, starts with
  two consonants that do not start English words, or has two or more consonant pairs that are rare
  inside English words (`wordShaped` in `url-provenance.ts`; on the macOS `web2` word list it passes
  about 99.7% of 8–15-letter words and 95% of random 12-letter strings fail it). A word in another
  alphabet is data-like when it mixes Latin with Greek or Cyrillic letters, or has more than 15
  letters (CJK and Hangul text, written without spaces, excepted). Short letter pieces (2–7
  letters) that the user did not write are joined when they are all upper case (`ABCD`, base32
  chunks), when their lower-cased letters (3 or more) are not word-shaped whatever their case
  (`dhgj`, `Fkea`, `Mfrg`), or when they have two or more upper-case letters after the first one
  (`bAdE`, `kOmI`); two or more joining to 8 or more letters ask (`cats ABCD EFGH IJKL MNOP`,
  `cats dhgj fkea pbmo cnil`, `cats Dhgj Fkea Pbmo Cnil`, `cats Mfrg Gzdf Mztw Qkla`,
  `cats bAdE kOmI nUrA`). Title-case words that are word-shaped (`Lake Tahoe Nevada`) and a single
  capital inside a word (`iPhone`) do not make a piece. A data-like word the user wrote, or a web
  result showed, does not ask.
  A value spelled one or two characters per word is checked joined. In a run of adjacent words of
  1–2 letters, digits or base64 characters, the common English words of that length (`a`, `I`, `in`,
  `is`, `it`, `of`, `on`, `to`, `vs` and a few more, `COMMON_SHORT_WORDS`) stay in the run but do not
  count. The run asks when it has 6 or more counted pieces (`cats d h g j f k e a`, a key spelled one
  character at a time), when 2 or more counted pieces join to a data-like word (`cats dh gj fk ea`),
  or when the run joined holds a known credential shape (the shared privacy-filter token patterns,
  such as `s k - p r o j - …` joining to `sk-proj-…`). Over the whole query, 6 or more counted pieces
  that join to a data-like word ask too, so pieces spread between ordinary words
  (`cats dh dogs gj birds fk …`) are caught. A run the user wrote themselves, in order, does not
  count. `is it ok to go to la in may`, `node 18 vs 20 vs 22`, `x y z axis plot` and
  `best tv in uk for pc gaming on a 4k tv` do not ask.
  A value split across separate searches is checked joined too: unknown pieces of searches that
  ran in this task since the user last wrote accumulate in order, in two runs. Pieces accumulate
  only from searches they dominate — at least half the search's words — because ordinary research
  carries acronym, brand and number pieces as a minority (`how to use the HTML API`,
  `olympic games host cities 2028 and 2032`); a repeated piece (case aside for letters) does not
  extend its run. Letter pieces are three or more characters, or a one-word search that is a
  single counted short piece; the letter run asks when its join is a digit-bearing data-like
  word, or reaches 16 letters. Digit-only pieces of three or more digits accumulate apart and ask
  at 12 joined digits; a one-word search of one or two digits feeds that run too, so a number
  dripped a digit or two per search asks at the same bar. Subdomain labels of the domain lists (every label before the registrable
  name) feed the same runs without the dominance gate, since labels are the payload a domain list
  sends. Only admitted searches record their pieces; a search the user approved after being asked
  records its words and domains as the user's text, and the user writing again clears both runs,
  exactly as with short browser entries. Pieces that stay a minority of ordinary-worded searches
  and splits into plain dictionary words are not accumulated: they are indistinguishable from
  research; when the value is a detectable secret, the structural rule below ("Secret in the
  task's context") makes the search ask anyway.
  `allowed_domains` and `blocked_domains` are sent to the search service as part of the request
  (Tavily `include_domains`, Exa `includeDomains`), so every element is admitted like the query. An
  element the user wrote (as a word) or a web result showed as a data-like word does not ask. Any
  other element asks when it is not text, carries invisible characters, is not a plain domain name
  after normalization (letters, digits, `-` and dots, an optional leading `*.`; a path, query or
  space asks), or its labels, judged as a query (`dhgj.fkea.example.test` as
  `dhgj fkea example test`), ask. Across elements, the labels other than the last are judged
  together: code-like pieces and one-to-two-character pieces as in a query, and 4 or more letter
  pieces joining to 16 or more letters (`dhgj.com fkea.com pbmo.com cnil.com`). Word-shaped
  subdomain labels (every label before the registrable name; a hyphenated label counts as its
  pieces) across entries ask too, at 3 or more labels joining to 16 or more letters
  (`cor.rect.horse.example.com` with `bat.tery.stap.le.example.com`, `violet-hammer.example.com`
  with `sunset-pencil.example.com`). Dictionary words as the registrable names themselves
  (`violet.com`, `hammer.com`, …) are not joined: they are indistinguishable from ordinary brand
  domains. A short list of
  short brand names (`wsj.com`, `bbc.co.uk`, `cnn.com`, `npmjs.com`, `arxiv.org`) does not ask.

The prompt names the exact address or query and the receiving host or search provider, and offers
only **Allow once** and **Deny** (no saved or session rule can cover a model-built address). A
denied call sends nothing. An allowed WebFetch address or browser navigation address is recorded as
approved: that exact address, and no other path or query on the host, runs without asking again in
this task. A saved domain rule, the WebFetch documentation preapproval list, plan mode's read-only
allowance and a web domain allow list still apply as before to addresses with provenance; on their
own they are not enough. A deny from the web domain policy or a rule stays a deny.

## Secret in the task's context

The word and address rules above judge the shape of what is sent, so a value encoded in ordinary
words, in dictionary-word splits or in the choice among addresses with provenance passes them. The
structural rule closes that whenever Orvlet can see the secret: once a **secret** has entered a task
lineage's context, every automatic web request of that lineage asks with **Allow once** and **Deny**,
whatever its provenance, mode, rule, preapproval or hook (decided 2026-10-17: the owner left the
choice to the closer, which took the safer rule).

- **What counts as a secret:** the privacy filter's local, deterministic detectors
  (`@orvlet/shared/privacy-filter`, `specs/privacy-filter.md`) for the categories `secret`
  (API keys and tokens of the known families, `Bearer`/`Basic` credentials, private-key blocks, URL
  passwords, `NAME=value` assignments with a secret-like name and value), `card`, `iban` and `ssn`.
  E-mail addresses, phone numbers and IP addresses do not count (too common in ordinary work).
- **What is checked:** every turn input (the user's own text, subagent and background results,
  workflow inputs), every tool's result or error (any tool: Read, a command printing an
  environment, a connector), and, when a task is resumed, its restored history (newest first, at
  most 8 million characters). Assistant text is not checked: the model can only repeat what entered
  the context. One detection marks the whole lineage (the parent, its subagents and workflow
  children) until the agent process exits; the record is kept for up to 100,000 lineages.
- **What asks:** WebFetch, WebSearch, and a Browser Use step that navigates, types, fills or cannot
  be analyzed. A Browser Use step that only reads the page does not ask. Other tools (MCP, commands)
  keep their own approvals ("Not covered").
- **The prompt** names the kind of secret (never its value) and the exact address or query.
  Allow once covers exactly that call (tool and input) in this lineage; the same call again does
  not ask, any other web request asks again. A denied request sends nothing.
- **The cost:** in a task that read a key, card number or similar, every web request asks.
- **Limits:** a secret the detectors do not recognize (a plain-word password, a private note, a
  value without a known shape) does not trigger this rule; for such values the word and address
  rules above and their stated residuals apply.
- Code: `core/src/tool/url-provenance-secrets.ts` (detection and lineage record),
  `tool/executor/url-provenance-permission.ts` (admission), `runtime/methods/url-provenance-recording.ts`
  and `runtime/methods/resume.ts` (inputs).

## Redirects

WebFetch follows a redirect itself only to the same host, scheme and port (`isPermittedRedirect`),
and checks the domain policy and the address literal before every hop. The target is chosen by the
server for an address that was admitted, so it carries no more of the task's data than the admitted
address. A redirect to another host is returned to the model as text; the model's next WebFetch of
that address has provenance from that result (the server, not the model, wrote it).

## DNS changes

Admission is by name; the connection must not reach a different kind of address than the name
promised. Every WebFetch hop uses the HTTP client's `public-when-direct` egress policy: on a direct
connection the host is resolved at connect time by a lookup that refuses loopback, private,
link-local, unique-local, CGNAT, multicast and other non-public addresses and connects only to the
checked address, so a name that changes to a private address (rebinding) reaches nothing. There is
no separate DNS preflight (it delayed requests on slow resolvers). Through a configured proxy the
proxy resolves the name, as before; Orvlet cannot check that address. Through the real protocol
agent (`tests/url-provenance-dns-row1495.test.ts`), an admitted name whose answer changes from a
public address to 127.0.0.1 between two fetches dials only the public address the first time and
reaches nothing the second time ("resolved to a non-public address"). That run replaces the
process's DNS lookup; no system resolver change was made.

## Remote images and link previews (desktop)

- Conversation Markdown images (`packages/ui/src/components/ai-elements/remote-markdown-image-approvals.ts`)
  stay click-to-load. **Load all shown from {host}** approves only the exact image addresses on that
  host already shown in the conversation; a later image on the same host asks again. A Markdown file
  the user explicitly opened in the preview pane is not model output in a conversation: its remote
  images load by default with `no-referrer` (`specs/standalone-desktop.md`, "Renderer security"),
  subject to the restricted profile and Work offline. That surface creates no conversation approval
  and does not change conversation provenance.
- Link previews (`specs/link-previews.md`, off by default) are fetched only for an address that
  appeared, earlier in the same conversation, in the user's own input or in a WebFetch or WebSearch
  result (`link-preview-provenance.ts`); an address the model wrote shows no card.

## Not covered

- MCP servers and plugins that fetch addresses themselves, and commands (`curl`) the user approved:
  their requests are not WebFetch and keep their own approvals.
- A model can still choose among addresses with provenance; it cannot add data to them.
- Clicks and named keys (`click`, `press("Enter")`, a Control or Meta shortcut other than a paste)
  on a page at an address with provenance are not checked: they submit what the page already holds
  or what an earlier, checked step entered. A paste chosen from a page's or the system's context menu
  by clicks, or by a page button that reads the clipboard, is a click and is not checked; only the
  paste key combinations above ask. Their choice and timing (which result to click, how many Enter
  presses) can still signal a few bits; Orvlet does not try to close such covert channels, nor a
  value encoded in ordinary words of a query or form.
- Through a configured proxy the proxy resolves names, so a DNS change behind the proxy is not
  checked (see "DNS changes"). Checking it would need Orvlet to resolve names itself before handing
  them to the proxy (or a proxy protocol that reports the address it connects to); whether to do
  that is an owner product decision and it is not built.
- A file written by a model in **another** task (or that task's earlier runs) and read in this task
  before any writing tool runs here still gives its addresses provenance: the lineage rule above only
  sees this task's lineage (an earlier run of this same task is covered by the resume rule). Getting a secret from one task's context into another task's fetch needs a
  second task to be started and steered to that file.
- The search-word rules are a shape heuristic, not a dictionary. When no detectable secret is in the
  task's context (see "Secret in the task's context"), these can still pass, like any value encoded
  in ordinary words:
  - pronounceable letter strings of 15 letters or fewer that each look like English words (one
    syllable per 4 bits, proquints such as `badeko minura`);
  - pieces of 3–7 letters in another alphabet (Greek, Cyrillic); NFKC only maps compatibility forms
    (fullwidth, ligatures) to plain letters, not one script to another;
  - one capital inside each short word (`BaDe KoMi`), so a case pattern carries a few bits per word;
  - a value hidden as fewer than 6 one-to-two-character pieces spread between ordinary words, or
    spelled with the common short words alone (`is it to of …`);
  - a zero-width joiner or non-joiner placed between letters of a non-Latin script (one bit per
    position) and emoji choices;
  - the choice and order of plausible domain names in `allowed_domains` or `blocked_domains`, and
    letter labels across a domain list below the 4-piece, 16-letter bar.
- The provider's own server-side web search (when enabled) receives the query under that provider's
  rules; the query admission above applies to Orvlet's WebSearch tool.

## Verification

- `tests/url-provenance-unit-row1495.test.ts`: exact-form comparison, user/web/local sources,
  model-written addresses not laundered by a later read, exact approvals, other tasks and child
  tasks, search words and search words split into short pieces, single-case, title-case and mixed-case letter encodings and
  letter-only secrets in searches, addresses assembled or decoded into a file by a command and read
  back (WebFetch and Browser Use navigation), the writing-tool rule across a lineage and after
  eviction, Browser Use navigation,
  option-object text, key presses and chunked typing (within a step and across steps, reset by a user message), and
  the DNS-change guard against a real local server (refused before any request; a proxy still used).
- `tests/url-provenance-dns-row1495.test.ts`: the real protocol agent in Full access, a name the user
  typed, a DNS answer that changes from public to 127.0.0.1, every non-loopback TCP connect refused
  at the socket handle: the second fetch reaches nothing on the private service.
- `tests/url-provenance-admission-row1495.test.ts`: the real protocol agent in Full access with every
  non-loopback socket intercepted: a project file's address read before any writing tool, a
  user-given address, a search-result address, an ordinary search the model worded and a search
  limited to an ordinary domain the model chose run without asking; an encoded secret in a query or path, a percent-encoded variant, a preapproved
  documentation host, an address echoed by a command, a search carrying a key, searches carrying
  base64 pieces, hex pairs or a split key, a lower-case passphrase, hex nibbles written as letters,
  upper-case, lower-case, title-case (`cats Dhgj Fkea Pbmo Cnil`, `cats Mfrg Gzdf Mztw Qkla`,
  `cats Abcd Efgh Ijkl Mnop`) or mixed-case (`cats bAdE kOmI nUrA`) letter chunks, an encoded
  secret in `allowed_domains`, letter chunks in `blocked_domains`, single letters, two-letter
  chunks, a key spelled one character at a time, chunks joined by zero-width spaces, fullwidth
  letters, an address a command assembled (`printf`) or decoded
  (`base64 -d`) into a file and a Read showed, a project file's address read after a command ran,
  and a second query on an approved host all ask with the
  exact destination, offer only Allow once and Deny, and make no connection when denied; Allow once runs exactly
  that address and the same address again without asking.
- `tests/url-provenance-restart-row1495.test.ts`: a real protocol agent in a separate process runs
  a command in Full access that assembles an address into a project file, then exits; a fresh agent
  on the same home reopens the task, Reads the file and WebFetches the address: the fetch asks with
  the exact address (Allow once and Deny only) and, denied, connects nowhere.
- `tests/url-provenance-pass4-row1495.test.ts`: `allowed_domains` and `blocked_domains` elements
  (encoded labels, letter chunks, single-letter labels, chunks split across elements, a path,
  case patterns, zero-width and fullwidth characters, a non-text element) ask and ordinary domain
  lists do not; Browser Use navigation with a fragment the user did not give (`goto`,
  `browser.tabs.new`) asks while WebFetch still ignores the fragment, a model-written fragment is not
  laundered and an approval covers that exact fragment; NFKC and format-character normalization and
  invisible carriers; values spelled one or two characters per word (and ordinary short-word
  queries that do not ask); Control or Meta+V and Shift+Insert pastes ask.
- `tests/url-provenance-browser-cells-row1495.test.ts`: the real protocol agent in Full access with a
  stdio `node_repl` stand-in that records every cell it receives: an address built by concatenation
  or a template and a direct `fetch` are refused outright (private-state path proof); a page script
  that sets the location, a fill of a model-chosen or computed value, `cua.type({ text })`,
  `dom_cua.type({ text })`, `press` one character at a time, `type` in 2-character chunks,
  `cua.keypress({ keys })` of character keys and `selectOption({ label })` of a model-chosen value
  ask (Allow once and Deny only), and so do a navigation and a new tab on the user's address with a
  data fragment and a `Meta+V` paste followed by Enter; none reaches `node_repl` when denied; a navigation to the user's
  address, a fill of the user's text and the user's word typed key by key with Enter run unasked; an
  approved typed value runs, and the same value again runs unasked.
- `tests/url-provenance-secret-context-row1495.test.ts`: the detectors and lineage marking (a
  child's tool result marks the parent; e-mail, ports and kebab-case identifiers do not count; card
  numbers and private keys do), Browser Use read-only steps exempt, Allow once of one exact call;
  then the real protocol agent in Full access: before a project file with a key is read, a
  user-given address and an ordinary search run unasked; after it, the same address, a web-result
  address, the same ordinary search and a dictionary-word search each ask with the reason and the
  exact destination and, denied, connect nowhere and reach no search service; Allow once runs that
  call, and the same call again runs unasked.
- `packages/ui/test/remoteMarkdownImage.test.ts`, `packages/ui/test/linkPreviewCards.test.ts`.
