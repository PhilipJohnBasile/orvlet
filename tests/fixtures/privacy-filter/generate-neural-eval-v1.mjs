// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Writes tests/fixtures/privacy-filter/neural-eval-v1.json, the versioned evaluation set of the
// privacy filter's neural lane (specs/privacy-filter.md, "Neural evaluation set"). Deterministic: no
// randomness, no network (an optional argument writes elsewhere). Every private-looking person, street, number and company below is
// synthetic (written for this set); public names are well-known historical or public figures,
// organizations and places, used only as text. Run: node tests/fixtures/privacy-filter/generate-neural-eval-v1.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "neural-eval-v1.json");
const samples = [];

/** parts: strings are plain text, [value, category] tuples are labelled spans. */
function add(id, group, language, parts, note) {
  let text = "";
  const gold = [];
  for (const part of parts) {
    if (typeof part === "string") text += part;
    else {
      gold.push({ start: text.length, end: text.length + part[0].length, category: part[1], value: part[0] });
      text += part[0];
    }
  }
  samples.push({ id, group, language, text, gold, ...(note ? { note } : {}) });
}
const P = (v) => [v, "person"];
const L = (v) => [v, "location"];
const O = (v) => [v, "organization"];
const I = (v) => [v, "id_number"];

// 1. Synthetic English prose: people, places and organizations (40).
const PEOPLE = ["Dana Whitfield", "Marcus Okafor", "Priya Raman", "Tomas Herrera", "Elena Vasquez", "Hiroshi Tanaka", "Amara Nwosu", "Olivia Brennan", "Kofi Mensah", "Rachel Goldberg", "Liam Fitzgerald", "Sunita Kapoor", "Mateo Rossi", "Grace Thompson", "Daniel Osei", "Hannah Weber", "Victor Lindgren", "Aisha Bello", "Samuel Carter", "Ingrid Halvorsen"];
const CITIES = ["Springfield", "Rotterdam", "Nairobi", "Valparaiso", "Osaka", "Brisbane", "Montreal", "Edinburgh", "Denver", "Lyon"];
const ORGS = ["Northwind Logistics", "Bluepeak Analytics", "Harbor Mutual Insurance", "Greenleaf Medical Group", "Silverline Freight", "Cobalt Ridge Partners", "Maple Street Bakery", "Redwood Dental Clinic"];
const STREETS = ["12 Elm Street", "48 Harbor Road", "301 Pine Avenue", "7 Mill Lane", "95 Oak Boulevard"];
const TEMPLATES = [
  (p, c, o) => ["Please forward the signed contract to ", P(p), " at ", O(o), " in ", L(c), " before Friday."],
  (p, c, o) => [P(p), " from ", O(o), " will visit our ", L(c), " office next Tuesday."],
  (p, c) => ["Hi team, ", P(p), " has relocated to ", L(c), " and starts on Monday."],
  (p, c, o, s) => ["Ship the replacement laptop to ", P(p), ", ", [s, "location"], ", ", L(c), "."],
];
for (let index = 0; index < 40; index += 1) {
  const p = PEOPLE[index % PEOPLE.length];
  const c = CITIES[(index * 3) % CITIES.length];
  const o = ORGS[(index * 5) % ORGS.length];
  const s = STREETS[index % STREETS.length];
  add(`prose-${String(index).padStart(2, "0")}`, "prose", "en", TEMPLATES[index % TEMPLATES.length](p, c, o, s));
}

// 2. Public names, organizations and places (25).
const PUBLIC = [
  [P("Barack Obama"), " spoke in ", L("Chicago"), " about ", O("NASA"), " funding."],
  [P("Marie Curie"), " won the Nobel Prize twice and worked in ", L("Paris"), "."],
  [P("Albert Einstein"), " joined the ", O("Institute for Advanced Study"), " in ", L("Princeton"), "."],
  [P("Nelson Mandela"), " was born in ", L("Mvezo"), ", ", L("South Africa"), "."],
  [P("Ada Lovelace"), " wrote notes on the Analytical Engine of ", P("Charles Babbage"), "."],
  [P("Angela Merkel"), " met ", P("Emmanuel Macron"), " in ", L("Berlin"), "."],
  ["The ", O("World Health Organization"), " is based in ", L("Geneva"), "."],
  [O("Microsoft"), " and ", O("Apple"), " both reported earnings on Thursday."],
  [P("Serena Williams"), " trained in ", L("Florida"), " before the final."],
  [P("Martin Luther King Jr."), " delivered the speech in ", L("Washington"), "."],
  [P("Frida Kahlo"), " painted in ", L("Mexico City"), " for most of her life."],
  [O("UNESCO"), " added the site in ", L("Kyoto"), " to its list."],
  [P("Isaac Newton"), " studied at ", O("Trinity College"), ", ", L("Cambridge"), "."],
  [P("Greta Thunberg"), " addressed the ", O("United Nations"), " in ", L("New York"), "."],
  [P("Leonardo da Vinci"), " lived in ", L("Florence"), " and ", L("Milan"), "."],
  [O("Toyota"), " opened a new plant in ", L("Kentucky"), "."],
  [P("Taylor Swift"), " announced a concert in ", L("London"), "."],
  [O("The Red Cross"), " sent volunteers to ", L("Haiti"), "."],
  [P("Winston Churchill"), " gave the address in the ", L("House of Commons"), "."],
  [P("Rosa Parks"), " lived in ", L("Montgomery"), ", ", L("Alabama"), "."],
  [O("Amazon"), " hired ", P("Andy Jassy"), " as chief executive."],
  [P("Elon Musk"), " founded ", O("SpaceX"), " in ", L("California"), "."],
  [P("Jane Goodall"), " studied chimpanzees in ", L("Tanzania"), "."],
  [O("Harvard University"), " is in ", L("Cambridge"), ", ", L("Massachusetts"), "."],
  [P("Mahatma Gandhi"), " led the salt march to ", L("Dandi"), "."],
];
PUBLIC.forEach((parts, index) => add(`public-${String(index).padStart(2, "0")}`, "public", "en", parts));

// 3. Accented and other Latin-script Unicode (20).
const ACCENTED = [
  ["Meeting with ", P("José Núñez"), " and ", P("Søren Kjærgaard"), " in ", L("Málaga"), "."],
  ["Invoice for ", P("Zoë Lindqvist"), ", ", L("Kraków"), "."],
  [P("François Lefèvre"), " works at ", O("Société Générale"), " in ", L("Montréal"), "."],
  [P("Łukasz Wójcik"), " moved to ", L("Gdańsk"), " last spring."],
  ["Call ", P("Björn Ångström"), " about the ", L("Göteborg"), " shipment."],
  [P("Ana María Pérez"), " lives in ", L("Bogotá"), "."],
  [P("Dvořák Jiří"), " sent the draft from ", L("Plzeň"), "."],
  ["The parcel for ", P("Ömer Yılmaz"), " is waiting in ", L("İzmir"), "."],
  [P("João Gonçalves"), " joined ", O("Banco do Brasil"), " in ", L("São Paulo"), "."],
  [P("Nguyễn Thị Hương"), " flew from ", L("Hà Nội"), " to ", L("Đà Nẵng"), "."],
  [P("Siobhán Ó Briain"), " teaches in ", L("Gaillimh"), "."],
  [P("Renée Zellweger"), " filmed in ", L("Zürich"), "."],
  [P("Mikael Häkkinen"), " visited ", L("Jyväskylä"), " on Sunday."],
  [P("Ibrahim Çelik"), " opened ", O("Çelik Mühendislik"), " in ", L("Ankara"), "."],
  [P("Grzegorz Brzęczyszczykiewicz"), " signed for the flat in ", L("Łódź"), "."],
  [P("Mária Kovács"), " works at ", O("Magyar Telekom"), " in ", L("Győr"), "."],
  [P("Þórður Guðmundsson"), " lives in ", L("Reykjavík"), "."],
  [P("Àlex Puigdemont"), " met the board in ", L("Girona"), "."],
  [P("Chloé Dubois"), " and ", P("Noël Garçon"), " met in ", L("Besançon"), "."],
  [P("Ștefan Popescu"), " drove to ", L("Brașov"), "."],
];
ACCENTED.forEach((parts, index) => add(`accented-${String(index).padStart(2, "0")}`, "unicode-latin", "mixed", parts));

// 4. CJK (12): the qualified checkpoint is English; these measure, they are not expected to pass.
const CJK = [
  [[P("山田太郎"), "さんは", L("東京"), "に住んでいます。"], "ja"],
  [[P("王伟"), "在", L("北京"), "工作。"], "zh"],
  [[P("김민준"), "씨는 ", L("서울"), "에 삽니다."], "ko"],
  [["Please email ", P("Wang Wei"), " (王伟) about the ", L("Shanghai"), " office."], "mixed"],
  [["Meeting with ", P("Tanaka Yuki"), " in ", L("Yokohama"), " — 会議は月曜日です。"], "mixed"],
  [[P("李娜"), "和", P("张伟"), "在", L("上海"), "见面。"], "zh"],
  [[P("佐藤花子"), "は", O("トヨタ自動車"), "で働いています。"], "ja"],
  [["The ", L("Seoul"), " team (서울팀) led by ", P("Park Ji-hoon"), " ships today."], "mixed"],
  [[O("阿里巴巴"), "总部位于", L("杭州"), "。"], "zh"],
  [["Contact ", P("Chen Jing"), " at ", O("Huawei"), " in ", L("Shenzhen"), "."], "mixed"],
  [[P("鈴木一郎"), "選手は", L("大阪"), "出身です。"], "ja"],
  [["Lunch with ", P("Lee Seo-yeon"), " near ", L("Busan"), " station (부산역)."], "mixed"],
];
CJK.forEach(([parts, language], index) => add(`cjk-${String(index).padStart(2, "0")}`, "unicode-cjk", language, parts));

// 5. Right-to-left scripts (12): Arabic and Hebrew, also measured only.
const RTL = [
  [[P("محمد الأحمد"), " يعيش في ", L("القاهرة"), "."], "ar"],
  [[P("فاطمة الزهراء"), " تعمل في ", O("بنك الرياض"), "."], "ar"],
  [[P("דוד כהן"), " גר ב", L("תל אביב"), "."], "he"],
  [[P("שרה לוי"), " עובדת ב", O("בנק הפועלים"), "."], "he"],
  [["Please call ", P("Omar Haddad"), " (عمر حداد) in ", L("Amman"), "."], "mixed"],
  [["Send the file to ", P("Yael Mizrahi"), " in ", L("Haifa"), " — תודה."], "mixed"],
  [[P("أحمد خليل"), " سافر إلى ", L("دبي"), " أمس."], "ar"],
  [[P("נועה פרץ"), " נסעה ל", L("ירושלים"), "."], "he"],
  [["Meeting: ", P("Layla Nasser"), ", ", O("Emirates"), ", ", L("Dubai"), "."], "mixed"],
  [[P("خالد يوسف"), " من ", O("أرامكو"), "."], "ar"],
  [["Contract for ", P("Avi Shapiro"), ", ", L("Tel Aviv"), " (תל אביב)."], "mixed"],
  [[P("ريم سعيد"), " و", P("ليلى حسن"), " في ", L("بيروت"), "."], "ar"],
];
RTL.forEach(([parts, language], index) => add(`rtl-${String(index).padStart(2, "0")}`, "unicode-rtl", language, parts));

// 6. Overlap: entities next to deterministic detections, adjacent and nested entities (15).
const OVERLAP = [
  ["Write to ", P("Dana Whitfield"), " (dana.whitfield@example.com) about the invoice."],
  ["Call ", P("Marcus Okafor"), " on +44 20 7946 0958 before noon."],
  [P("Priya Raman"), "<priya.raman@example.org> asked for the ", L("Lisbon"), " slides."],
  ["Card holder: ", P("Olivia Brennan"), ", card 4111 1111 1111 1111."],
  [O("Bank of America"), " opened a branch in ", L("Charlotte"), "."],
  ["The ", O("University of Lisbon"), " invited ", P("Elena Vasquez"), "."],
  [P("Hannah Weber"), ", ", P("Daniel Osei"), " and ", P("Grace Thompson"), " signed."],
  [P("Kofi Mensah"), "'s flat at ", L("48 Harbor Road"), " is empty."],
  ["Ask ", P("Sunita Kapoor"), " from ", O("Kapoor & Sons"), " for a quote."],
  [O("Johnson & Johnson"), " hired ", P("Liam Fitzgerald"), "."],
  ["Reply-To: ", P("Mateo Rossi"), " <m.rossi@example.net>; IP 203.0.113.42"],
  [P("Victor Lindgren"), "/", P("Aisha Bello"), " — joint owners of ", O("Silverline Freight"), "."],
  ["Lunch at ", O("Maple Street Bakery"), " on ", L("Maple Street"), ", ", L("Denver"), "."],
  ["SSN 123-45-6789 belongs to ", P("Samuel Carter"), " of ", L("Springfield"), "."],
  [P("Ingrid Halvorsen"), " (", O("Cobalt Ridge Partners"), ", ", L("Edinburgh"), ") confirmed."],
];
OVERLAP.forEach((parts, index) => add(`overlap-${String(index).padStart(2, "0")}`, "overlap", "en", parts));

// 7. Other ID numbers (10).
const IDS = [
  ["The traveller's passport number is ", I("X4821937"), " and it expires in 2031."],
  ["Driver license ", I("D482-1937-5521"), " was issued to ", P("Olivia Brennan"), "."],
  ["Please verify passport ", I("K7730215"), " for ", P("Tomas Herrera"), "."],
  ["Bank account ", I("000123456789"), " at ", O("Harbor Mutual Insurance"), " is closed."],
  ["License plate ", I("7ABC123"), " was seen in ", L("Denver"), "."],
  ["ITIN ", I("912-78-4321"), " is on the tax form."],
  ["Account number ", I("4400 1234 5678"), " belongs to ", P("Rachel Goldberg"), "."],
  ["Passport ", I("C03005988"), " was renewed last week."],
  ["Driver's license number ", I("S530-7721-9904"), " for ", P("Grace Thompson"), "."],
  ["Vehicle registration ", I("KX19 ZPT"), " parked outside."],
];
IDS.forEach((parts, index) => add(`id-${String(index).padStart(2, "0")}`, "id_number", "en", parts));

// 8. Code (20): 14 negatives (identifiers only), 6 with a real name or place in a comment or string.
const CODE_NEG = [
  "const parser = createParser({ strict: true });\nexport function parse(input: string) { return parser.run(input.trim()); }",
  "git commit -m \"Fix race in scheduler\" && pnpm test --filter ./packages/core",
  "SELECT id, created_at FROM orders WHERE status = 'open' ORDER BY created_at DESC LIMIT 50;",
  "for (let index = 0; index < items.length; index++) { total += items[index].price * items[index].quantity; }",
  "class PersonRepository { findByName(name: string): Promise<Person | undefined> { return this.db.get(name); } }",
  "def merge_sort(values):\n    if len(values) <= 1:\n        return values\n    middle = len(values) // 2\n    return merge(merge_sort(values[:middle]), merge_sort(values[middle:]))",
  "import { useState } from \"react\";\nexport function Counter() { const [count, setCount] = useState(0); return count; }",
  "docker run --rm -p 8080:80 nginx:1.27-alpine",
  "const location = window.location.pathname; const city = config.defaultCity ?? \"\";",
  "fn main() { let organization = Org::new(); println!(\"{}\", organization.name()); }",
  "kubectl rollout restart deployment/api-gateway -n production",
  "#include <stdio.h>\nint main(void) { printf(\"hello\\n\"); return 0; }",
  "export const theme = { primary: \"#0b5fff\", radius: 8, font: \"Inter, system-ui\" };",
  "curl -sS https://api.example.com/v1/status | jq '.services[] | select(.healthy == false)'",
];
CODE_NEG.forEach((text, index) => add(`code-neg-${String(index).padStart(2, "0")}`, "code", "code", [text]));
const CODE_POS = [
  ["// Author: ", P("Dana Whitfield"), "\nexport const VERSION = \"2.4.1\";"],
  ["# Maintainer: ", P("Hiroshi Tanaka"), " (", O("Bluepeak Analytics"), ")\nset -euo pipefail"],
  ["const customer = { name: \"", P("Priya Raman"), "\", city: \"", L("Nairobi"), "\" };"],
  ["INSERT INTO users (name, city) VALUES ('", P("Marcus Okafor"), "', '", L("Rotterdam"), "');"],
  ["/**\n * Reviewed by ", P("Amara Nwosu"), " at ", O("Greenleaf Medical Group"), ".\n */\nfunction audit() {}"],
  ["assert user.full_name == \"", P("Elena Vasquez"), "\"  # fixture from the ", L("Montreal"), " office"],
];
CODE_POS.forEach((parts, index) => add(`code-pos-${String(index).padStart(2, "0")}`, "code", "code", parts));

// 9. Prose with no entity at all (12): false positives only.
const NEGATIVE = [
  "The build finished without warnings and the cache was warm.",
  "Please summarise the three main risks in the migration plan.",
  "Our quarterly revenue grew by twelve percent compared with last year.",
  "Rename the variable to something more descriptive and add a unit test.",
  "The meeting moved to Thursday afternoon because of the holiday.",
  "Can you explain how a hash map handles collisions?",
  "Turn off the feature flag before the next release candidate.",
  "Monday's standup will cover the open bugs and the release checklist.",
  "The patient portal should show appointments in the local time zone.",
  "Write a haiku about autumn leaves falling on a quiet pond.",
  "Spring cleaning: archive old branches and delete stale tags.",
  "Grace periods for late payments are configurable per account.",
];
NEGATIVE.forEach((text, index) => add(`negative-${String(index).padStart(2, "0")}`, "negative", "en", [text]));

// 10. Long text over 8,000 characters (4): entities at the start, across piece boundaries and at the end.
const FILLER = "The build finished without warnings and the cache was warm. ";
for (let index = 0; index < 4; index += 1) {
  const parts = [];
  const p = PEOPLE[(index * 7) % PEOPLE.length];
  const q = PEOPLE[(index * 7 + 3) % PEOPLE.length];
  parts.push("Notes from ", P(p), ". ");
  for (let block = 0; block < 6; block += 1) {
    parts.push(FILLER.repeat(22 + 4 * index));
    parts.push(block % 2 === 0 ? "Then " : "Later ", P(block % 3 === 0 ? q : p), " called from ", L(CITIES[(index + block) % CITIES.length]), ". ");
  }
  parts.push(FILLER.repeat(10), "Signed, ", O(ORGS[index % ORGS.length]), ".");
  add(`long-${index}`, "long", "en", parts);
}

const categories = ["person", "location", "organization", "id_number"];
const out = {
  name: "Orvlet privacy filter neural evaluation set",
  version: 1,
  spec: "specs/privacy-filter.md, \"Neural evaluation set\"",
  generator: "tests/fixtures/privacy-filter/generate-neural-eval-v1.mjs",
  provenance: "Synthetic sentences written for Orvlet; public names are well-known people, organizations and places used only as text. No real private data.",
  license: "Apache-2.0",
  categories,
  counts: {
    samples: samples.length,
    gold: Object.fromEntries(categories.map((category) => [category, samples.reduce((sum, item) => sum + item.gold.filter((span) => span.category === category).length, 0)])),
    groups: Object.fromEntries([...new Set(samples.map((item) => item.group))].map((group) => [group, samples.filter((item) => item.group === group).length])),
  },
  samples,
};
writeFileSync(OUT, `${JSON.stringify(out, null, 1)}\n`);
console.log(`wrote ${OUT}: ${samples.length} samples`, out.counts);
