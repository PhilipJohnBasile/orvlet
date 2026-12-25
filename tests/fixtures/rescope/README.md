# Fixtures for the re-scoped domain workspaces (rows 1482, 1484, 1486, 1487)

Downloaded once on 2026-10-17 for these tests; nothing is fetched when the tests run.

| File | Source | Licence | SHA-256 (as downloaded) |
| --- | --- | --- | --- |
| `health/*-example.json`, `health/medicationstatementexample1.json`, `health/patient-example.json` | HL7 FHIR R4 examples, `https://hl7.org/fhir/R4/<name>.json` | CC0 (FHIR specification) | heart-rate `d87f95a9…94d3`, bloodpressure `458ed58f…c80e`, body-height `03fc509c…5a824`, condition `450c80e7…dc` |
| `health/ccd2.xml` | HL7 C-CDA-Examples, `Documents/CCD/CCD 2/CCD.xml` | CC0 (repository licence) | `c5c60ef2281f66a69581ea7671188adb0bc3585c37828470eeb565c778a5970e` |
| `health/export.xml` | Written for these tests in the Apple Health export format | CC0, synthetic, no real person | |
| `filings/CIK0000320193-submissions.json.gz`, `filings/CIK0000320193-companyfacts.json.gz` | SEC EDGAR `data.sec.gov/submissions/CIK0000320193.json` and `/api/xbrl/companyfacts/CIK0000320193.json` (gzip of the response) | Public SEC data | submissions `aad00f6a…2e`, facts `73a86c6a…b9c43` |
| `filings/aapl-20240928.htm.gz` | Apple Inc. FY2024 Form 10-K (accession 0000320193-24-000123) as kept in the edgartools test data (`data/html/Apple.10-K.html`, MIT); `www.sec.gov` refused an undeclared automated client | Public SEC filing | `ba4222c4fbd8ddfbd63982bcef63ffefba232bf079a89d628418be5f10935af0` |
| `legal/usc17.xml.gz` | OLRC release point 119-120, `uscode.house.gov/download/releasepoints/us/pl/119/120/xml_usc17@119-120.zip` (the XML inside, gzipped) | Public domain (17 U.S.C. § 105) | zip `aa970d45…3e6c`, XML `815ca21c17028f0c792d7e3c88644cd2a246d0a85a92a386224ff88fb8a94999` |
| `legal/campbell.json`, `legal/sony.json`, `legal/kelly.json` | Caselaw Access Project, `static.case.law/us/510/cases/0569-01.json`, `/us/464/cases/0417-01.json`, `/f3d/336/cases/0811-01.json` | Public domain case law | campbell `023f5b18…db19d`, sony `2de4b0d1…16d0` |
| `legal/blog-policy.md`, `legal/playbook.json` | Written for these tests | CC0, synthetic | |
| `analytics/*` | Generated for these tests (`orders.csv`, `crm.sqlite`, `products.parquet`, `model.json`) | CC0, synthetic | |
