# Changelog

## [0.3.1] — 2026-12-23

### Added

- **`--header "Name: value"`** — send a header on every request the validator
  makes: the capability document, `/llms.txt`, each free-content attempt,
  discovery and each 402 probe. Repeatable. This is what a staging gate needs to
  validate a build before it becomes the live upstream: the gate header has to
  travel on the same-origin links the validator follows, not only the first
  request. Values are validated (RFC 9110 field-name token; CR, LF and NUL
  refused), and extras merge last so an operator can override a default. `Accept`
  is deliberately overridable but doing so changes what the MDF checks see.
  Covered by `src/request.test.ts` and an end-to-end assertion that the header
  reaches every request family.
- **`--max-probes <n>`** — cap 402 probes at a whole number from 1 to 100
  (default 10). `--priced-url` targets count towards the cap and come first.
  Implies `--check-headers`. An explicit cap reports a cut list at `info`; the
  default cap stays a `warn`. `--delay` is now a minimum gap between the starts
  of any two consecutive requests in a run — `/mdf.json`, `/llms.txt`, the root
  signal request, each free-content attempt, `/.well-known/x402` and each 402
  probe — measured from request start and applied before the abort timer, with
  no wait before the first request.

### Fixed

- **The User-Agent reports the real version.** It still said
  `mdf-validator/0.2.0` after the 0.3.0 release because the string was a second
  literal. `--version` and the UA now both read `src/version.ts`.
- **A valid `/mdf.json` is authoritative for priced URLs (#84).** `/llms.txt`
  note discovery is skipped when a schema-valid `/mdf.json` exists or
  `/.well-known/x402` lists resources; an invalid parsed document keeps its
  source-3 role but does not switch notes off. The note heuristic strips URLs
  and markdown link targets and matches only a standalone `402`, the words
  `paid`/`priced`, or `x402` with an amount and unit. A 200 on a URL from an
  `/llms.txt` note, or from `/.well-known/x402` when a valid `/mdf.json`
  declares it free, is now a warning rather than a failure.
- **Free-content probing uses an ordered candidate list (#74).** Free
  `/llms.txt` entries (metadata and non-page extensions dropped, JSON/API-titled
  entries moved to the back) plus `/` when free are tried in order, at most 3
  of them. A JSON feed is no longer probed as if it were a page. HTML without
  `Vary: Accept` falls through to the next candidate; HTML with `Vary: Accept`
  still fails; if nothing negotiates markdown, one warning lists the attempts
  instead of reporting two errors. **Changed verdict:** a site that serves only
  HTML without `Vary: Accept` everywhere now gets a warning, not 2 errors.
  Markdown without `X-MDF-Version` still fails.

### Tests

104 tests (`bun test`), including new end-to-end regressions for #74, #84 and
#70.

## [0.3.0] — 2026-11-11

Spec 0.3.1 support (Vikunja #69). 0.3.1 only loosens the schema — a
non-`exact` scheme defines its own asset identifier — so nothing here changes
what a 0.3.0 document has to look like; what changes is that a rail the
declaration omits is now spotted. This is the first validator release that
supports spec 0.3.x (0.2.0 targeted 0.3.0).

### Changed

- **The one-to-one check compares presence across every rail, not only the
  ones we can evaluate** (`checkMdfSemantics` in `src/evaluate.ts`). Before,
  the comparison set was `rails.filter(classifyRail(...).kind === "evaluated")`,
  so a non-`exact` rail was invisible on both sides: a faithful declaration got
  a false "declared but not offered" warning, and a declaration that omitted a
  rail the 402 offered passed. Now an offered rail that is not declared is a
  **failure** (`offered in accepts[] but not declared in mdf.json`), a declared
  rail that is not offered stays a **warning** (`may be degraded`), and a
  declared rail that is offered with a different `asset` or `amount` is a
  failure. Per-rail semantic checks still run only for `evaluated` rails, and
  an unknown scheme still gets its per-rail "non-standard, not evaluated"
  warning — a rail we cannot evaluate never fails the offer.
- **Network normalisation for that comparison** (`normaliseRailNetwork` in
  `src/network.ts`): a CAIP-2 id is used as written; an alias carrying a numeric
  `chainId` on the entry becomes `eip155:<chainId>` (how ProofLines names
  Monad: `monad-testnet` + `chainId: 10143`); otherwise the legacy alias table
  applies; otherwise the value is compared literally.
- **`asset` is compared exactly except for 0x addresses**, where EIP-55 casing
  is a checksum rather than part of the identity. A non-`exact` scheme's opaque
  identifier is whatever its own spec says it is.
- **`network` is scoped to the scheme too (vendored from spec 0.3.1).** A
  402 `accepts[]` entry with a non-`exact` scheme may name its network with a
  bounded opaque identifier (for example ProofLines' `monad-testnet` plus
  `chainId`); an `exact` entry still requires CAIP-2. `mdf.json` always
  requires CAIP-2, and the alias normalisation above only applies when reading
  a 402.
- **Requirement messages are generation-wide.** "MDF 0.3.0 requires …" and
  "not MDF 0.3.0 conformant" became "MDF 0.3.x", so a 0.3.1 document is not
  reported against a version-pinned string.

### Added

- **`--mdf-json <path>`** — validate a local `/mdf.json` against a live site in
  place of fetching one. Its schema result is reported the same way, and the
  document drives the `accepts[]` agreement and token-access checks, so a
  drafted capability document can be tested before it is published.
- Fixtures for the ProofLines two-rail shape (`mdf-prooflines-two-rail.json`,
  `mdf-prooflines-usdc-only.json`) and the 0.3.1 spec example
  (`mdf-spec-native-asset-rail.json`), with tests for the pass, the
  undeclared-rail failure, the declared-but-absent warning, an asset mismatch
  and an amount mismatch.

### Vendored

- `src/schemas/mdf.schema.json` and `src/schemas/mdf-402.schema.json`
  re-vendored from `bitcryptic-gw/mdf` `d02e75f` (spec 0.3.1, revision 1); new
  sha256s are recorded in `src/vendor/SOURCES.md`.

## [0.2.0] — 2026-11-09

Spec 0.3.0 / x402 v2 support (Vikunja #58–#60). Validates what an x402 v2
publisher actually serves, not only what an MDF site declares.

### Added

- **Per-rail evaluation of x402 v2 offers.** Each `accepts[]` entry is checked
  on its own. A known scheme on a known network is fully checked; a
  non-standard scheme or an unverifiable network produces a **per-rail
  warning** (`non-standard scheme … not evaluated`) and never fails the other
  rails or the offer. Fixes the bucket-C behaviour from the 2026-11-08
  ProofLines run, where the whole offer failed before any rail was examined.
- **`PAYMENT-REQUIRED` support.** The header is decoded (size-limited before
  decoding, base64 tolerant of padding and the URL-safe alphabet), validated
  through the same path as the body, and compared field for field. A mismatch
  names the first differing pointer. Malformed input is its own failure.
- **402 URL discovery from four sources**, in priority order: `--priced-url`,
  `/.well-known/x402`, `mdf.json` priced rails matched against real
  `llms.txt` URLs, and `llms.txt` entries with a 402/x402/paid note.
- **`--priced-url <url>`** (repeatable) and **`--paid-response <file>`** (a
  captured paid 200; the validator never makes a payment).
- **`--delay <ms>`**, to space probes on third-party sites.
- **CAIP-2 parsing and legacy network normalisation** (`base`,
  `base-sepolia`, `base_sepolia`, `lightning`, …).
- **Asset and EIP-712 domain checks per network.** `extra.name`/`extra.version`
  are compared against the vendored upstream asset table: mainnet USDC is
  `"USD Coin"`, Base Sepolia's is `"USDC"`. A wrong name is a **failure**, with
  a message explaining that EIP-3009 signatures are bound to the domain. An
  asset address that is not the table's entry is a warning ("not verifiable"),
  because a rail may legitimately price another token.
- **Semantic checks the schema cannot express**, for MDF 0.3 sites:
  `accepts[]` ↔ `mdf.json` rails one-to-one (a missing rail warns — it may be
  degraded — an extra or mismatched rail fails); `access: "token"` requires
  `auth.endpoint` (the schema encodes the contrapositive, the validator checks
  the direct form too); the price summary states every rail's amount; the 402
  is `no-store`; `X-MDF-Version` is present.
- **x402 v1 / MDF 0.2 tolerance.** Legacy shapes are normalised into the same
  per-rail model and reported as "x402 v1 (legacy)" — informational for a
  third-party site, a failure for a site that declares MDF 0.3.x, which is a
  v2 hard cut.
- **CORS warning** when `Access-Control-Allow-Origin` is set without
  `PAYMENT-REQUIRED`/`PAYMENT-RESPONSE` in `Access-Control-Expose-Headers`.

### Changed — behaviour

- **`/mdf.json` no longer gates the other checks** (finding B1). `/llms.txt`,
  the header checks and the 402 checks run regardless, and an invalid
  `/mdf.json` is still an error — a site claiming MDF conformance is held to it.
- **A missing `/mdf.json` is a warning only when the site gives no other MDF
  signal.** If any response carries `X-MDF-Version`, `/llms.txt` references
  `mdf.json`, or a 402 carries `extensions.mdf`, the absent document is an
  **error** and the message names the signal that triggered it (for example
  "site declares MDF via X-MDF-Version … but /mdf.json is missing (HTTP 404)").
  Severity only — no check is gated on it. A clean third-party x402 publisher
  with no MDF signals still exits 0.
- **A `/mdf.json` served as HTML is reported as what it is** ("response is not
  valid JSON (served as text/html — likely an HTML page or SPA fallback)").
- **Which `/mdf.json` schema applies is decided by the declared
  `mdf_version`**: 0.3.x is checked against the 0.3.0 schema, everything else
  against the 0.2.0 schema and reported as legacy.
- **`--check-headers` implies nothing about `/mdf.json` success**; the CLI's
  exit code is 1 only for error-level results. Warnings do not fail a run.
- **Requests carry an identifying `User-Agent`** (`mdf-validator/0.2.0
  (+https://github.com/bitcryptic-gw/mdf)`), overridable with
  `MDF_VALIDATOR_UA`.

### Vendored

- `src/schemas/mdf.schema.json`, `src/schemas/mdf-402.schema.json` — spec
  0.3.0 at `bitcryptic-gw/mdf@d5bf772`.
- `src/schemas/legacy-0.2/*` — spec 0.2.0 at `e8f398e`, kept for reading older
  sites.
- `src/vendor/upstream/defaultAssets.ts` + `defaultAssets.json` — x402
  `513dd66d2b3eb2388065f9923d81aa496e626082`.

Paths, commits and sha256 for every file: `src/vendor/SOURCES.md`.

### Tests

56 tests (`bun test`): per-rail evaluation, header agreement, per-network
EIP-712 domains, mdf.json agreement, token access, legacy normalisation,
discovery, and a local-server integration test for the B1 decoupling.
