# mdf-validator

CLI tool to validate MDF (Markdown First) site compliance.

Fetches `/mdf.json` from a site, validates it against the MDF schema, checks `/llms.txt` reachability, and optionally verifies that content URLs respond with correct MDF headers.

**Spec:** https://github.com/bitcryptic-gw/mdf (0.3.1 / x402 v2)  
**Status:** v0.3.1 — spec 0.3.0–0.3.1: per-rail x402 v2 checks, `PAYMENT-REQUIRED`, v1 tolerance, presence-based one-to-one check, `--mdf-json`, `--header`, `--max-probes`, ordered free-content probing and tighter priced-URL discovery

---

## Install

### Build a standalone binary

```bash
git clone https://github.com/bitcryptic-gw/mdf-validator.git
cd mdf-validator
bun install
bun run build          # current platform
bun run build:linux    # linux x64
bun run build:mac      # macOS arm64
```

The compiled binary has no runtime dependencies — dependencies (including the
Ajv JSON Schema validator) are bundled in at compile time, so the binary can be
copied anywhere. Building from source requires `bun install` first; the
committed `bun.lock` pins the dependency set.

To run from source instead:

```bash
bun run src/index.ts -- https://your-site.com
```

---

## Usage

```bash
# Validate /mdf.json schema
mdf-validate https://mdf-demo.bitcryptic.com

# Check /llms.txt, free-content headers, and every discoverable 402
mdf-validate --check-headers https://mdf-demo.bitcryptic.com

# Probe a specific priced URL (repeatable; implies --check-headers)
mdf-validate --priced-url https://example.com/premium https://example.com

# Check a captured paid 200 (no payment is made by the validator)
mdf-validate --paid-response capture.json https://example.com

# Validate a local mdf.json against the live site, without publishing it first
mdf-validate --mdf-json ./draft-mdf.json https://prooflines.org

# Send a header on every request (repeatable) — e.g. a staging gate that routes
# a pre-prod conformance run to a specific upstream
mdf-validate --check-headers --header "X-Gate: preflight-v1" https://example.com

# Be polite when probing someone else's site (cap the 402 probes, space requests)
mdf-validate --check-headers --max-probes 3 --delay 2000 https://example.org

# Machine-readable JSON output
mdf-validate --json https://mdf-demo.bitcryptic.com

# Custom timeout (ms)
mdf-validate --timeout 5000 https://mdf-demo.bitcryptic.com
```

`--header` applies to **every** request the validator makes: the capability
document, `/llms.txt`, each free-content attempt, discovery, and each 402 probe.
That is what makes a same-origin gate work — the header has to be on the
followed links too, not just the first request. It merges last, so it can
override a default; overriding `Accept` changes what the MDF header and 402
checks see, so do that deliberately.

---

## Probing someone else's site

Be a polite guest: cap the 402 probes, space requests out, and identify your
run if you are doing an interop check. No payment is ever made by the validator.

```bash
MDF_VALIDATOR_UA="mdf-validator-interop/74 (+https://github.com/bitcryptic-gw/mdf)" \
  mdf-validate --check-headers --max-probes 3 --delay 2000 https://example.org
```

Worst-case request count for one `--check-headers` run:

- with a parsed `/mdf.json`: `/mdf.json` (1) + `/llms.txt` (1) + up to 3
  free-content attempts + `/.well-known/x402` (1) + the 402 cap = **6 + cap**
  (16 at the default cap of 10; 15 with `--mdf-json`, which skips the
  `/mdf.json` fetch);
- with no parsed `/mdf.json`: 1 attempt at `/mdf.json` + `/llms.txt` (1) + 1
  root signal request + 0 free-content attempts (there is no free pricing map
  to pick from) + `/.well-known/x402` (1) + the 402 cap = **4 + cap** (14 at the
  default).

`--max-probes 3 --delay 2000` therefore makes at most 9 requests with a parsed
`/mdf.json` (or 7 without one), with each request starting at least 2 seconds
after the previous request starts.

---

## Output

**Passing site** (`mdf-validate https://mdf-demo.bitcryptic.com`):
```
✅ https://mdf-demo.bitcryptic.com/mdf.json — valid (MDF v0.3.1)
✅ https://mdf-demo.bitcryptic.com/mdf.json (version) — declares MDF 0.3.1 — checked as 0.3.x

2/2 checks passed
```

**Failing site:**
```
❌ https://example.com/mdf.json — schema validation failed (checked against MDF 0.x)
   /pricing/default: must have required property 'rails'
   /pricing/sections/~1premium~1**/rails/0/amount: must match pattern "^[1-9][0-9]*$"
⚠️  https://example.com/llms.txt — not reachable (404)

0 passed, 1 failed, 1 warnings
```

**JSON output:**
```json
{
  "summary": {
    "passed": 5,
    "failed": 0,
    "warned": 0,
    "total": 5,
    "valid": true
  },
  "checks": [...]
}
```

Exit code is `0` if all checks pass or warn, `1` if any check fails at error
level. A missing `/mdf.json`, a non-standard rail, an unverifiable network and
a CORS expose-list omission are warnings.

---

## How the 402 checks pick their URLs

Probe URLs are never fabricated from a pricing glob — a free `/docs/**` tier
does not imply `/docs` exists. Four sources are used, in priority order, and
de-duplicated by path:

1. `--priced-url <url>`, repeated (the operator asserting "this is priced").
2. `/.well-known/x402` — the site's own index of paid resources. This is what
   a non-MDF x402 publisher actually serves, and it is why the 402 checks work
   on a site with no `/mdf.json`.
3. `/mdf.json` pricing — sections whose `rails` are non-empty, matched against
   real `/llms.txt` URLs. A parsed but schema-invalid document still feeds this
   source, but is not authoritative for anything else.
4. `/llms.txt` notes — only when there is neither a schema-valid `/mdf.json`
   nor a `/.well-known/x402` that lists resources, and only as a guess. Link
   targets and URLs are stripped before matching; only a standalone `402`
   token, the words `paid`/`priced`, or `x402` with an amount and unit (such as
   `0.003 USDC`, `$0.01` or `1 sat`) count. "now on x402 v2 with Lightning and
   USDC" is not a price.

At most 10 URLs are probed per run by default; `--max-probes <n>` sets a cap
from 1 to 100 (whole numbers only) and implies `--check-headers`.
`--priced-url` targets count towards the cap and come first. When the cap cuts
the list, the notice is a warning by default and `info` when `--max-probes` was
given explicitly. `--delay <ms>` sets a minimum gap between the starts of any
two consecutive requests in a run — `/mdf.json`, `/llms.txt`, the root signal
request, each free-content attempt, `/.well-known/x402` and each 402 probe; use
2000 on third-party sites.

A 200 on a URL treated as priced is a failure when the operator asserted it
(`--priced-url`), when `/mdf.json` priced it, or when `/.well-known/x402` lists
it and no valid `/mdf.json` declares it free. It is a warning when the only
evidence is an `/llms.txt` note (inferred, not declared), or when a valid
`/mdf.json` declares the path free and contradicts `/.well-known/x402`; the
message names both documents.

## The `/mdf.json` check

The `/mdf.json` check is **not** a gate. The x402 checks run whether or not it
parses, and a 200 that is not JSON says so explicitly, including the "served as
text/html" case that means an SPA fallback answered the request.

Its **severity depends on what else the site says**. A missing or unparseable
`/mdf.json` is a warning when there is no other MDF signal — plenty of x402
publishers are not MDF sites, and they should not fail for it. It is an error
when the site signals MDF elsewhere: any response carries `X-MDF-Version`,
`/llms.txt` references `mdf.json`, or a 402 carries `extensions.mdf`. The
message names the signal that triggered the upgrade.

## How the free-content probe works

The probe builds an ordered candidate list: free `/llms.txt` entries in file
order, then `/` if it is free and not already listed. Metadata paths and paths
ending in a non-page extension (`.json`, `.jsonl`, `.xml`, `.txt`, `.pdf`,
`.zip`, images, audio, video, ...) are dropped. Entries whose title or note
(not URL) contains the whole word `JSON` or `API` move to the back of the list
rather than being dropped, because an "API guide" can be a normal page. At most
3 candidates are tried; like every request in the run, they are paced by
`--delay`.

For each response:

| response | action |
|---|---|
| 200, `text/markdown` | `X-MDF-Version` present passes, missing fails. Stop |
| 200, `text/html`, `Vary` includes `Accept` | `fail`: claims to negotiate markdown but served HTML. Stop |
| 200, `text/html`, `Vary` does not include `Accept` | No markdown variant for this URL, as the spec allows. Try the next |
| 200, any other media type | Not a page. Try the next |
| not 200, or a network error | Inconclusive. Try the next |

`Vary` is parsed as a comma-separated, case-insensitive token list;
`Accept-Encoding` is not `Accept` and `*` does not count. Media types are
compared case-insensitively with parameters ignored. If no candidate returns
markdown, one warning lists every URL tried and why it was passed over
("couldn't confirm markdown negotiation") rather than reporting a pass. If
there are no candidates at all, the "skipped" warning stays.

---

## Validating a local `/mdf.json`

`--mdf-json <path>` reads the declaration from a file instead of fetching
`/mdf.json` from the site. Everything downstream is unchanged: the document is
schema-checked against the version it declares, its result is reported in the
same place, and it drives the `accepts[]` agreement and token-access checks
exactly as a fetched one would.

This is how a draft capability document is tested against a live site before it
is published:

```bash
mdf-validate --mdf-json ./draft-mdf.json --priced-url https://prooflines.org/monad/x402/concentration-hhi https://prooflines.org
```

A local document that cannot be read, is not JSON, or fails its own schema is
an **error** — the operator named the file, so there is nothing "unavailable"
about it. A fetched `/mdf.json` that is missing stays a warning for a site with
no other MDF signal, as above.

Because the document is treated as the site's own declaration, the MDF-site
checks follow from it: a 402 that does not carry `extensions.mdf` or a response
without `X-MDF-Version` will be reported against a site that would otherwise be
read as a plain x402 publisher. That is the point of the flag — it answers
"would this declaration be correct for this site?" — not a change in the
severity rules.

---

## What it checks

| Check | Where |
|-------|-------|
| `/mdf.json` present, JSON, valid against the schema for the version it declares | always |
| `/llms.txt` reachable | `--check-headers` |
| Up to 3 free-content candidates tried in order; `text/markdown` with `X-MDF-Version` passes, HTML claiming `Vary: Accept` fails, no negotiated markdown is one warning | `--check-headers` |
| 402 body is a valid x402 v2 `PaymentRequired` (closed root, open `accepts[]`, open `extensions`) | `--check-headers` / `--priced-url` |
| `PAYMENT-REQUIRED` decodes, validates, and agrees with the body field for field | same |
| Each rail: known scheme+network fully checked; unknown scheme/network warns per rail and never fails the offer | same |
| CAIP-2 networks parsed; legacy names (`base`, `base-sepolia`) normalised for comparison | same |
| Asset and **EIP-712 domain** (`extra.name`/`extra.version`) per network — mainnet USDC is `"USD Coin"`, Sepolia `"USDC"` | same |
| `accepts[]` matches `/mdf.json` rails one-to-one, compared on (scheme, normalised network, asset, amount). An offered rail that is not declared **fails**; a declared rail that is not offered **warns** (it may be degraded) | same, MDF 0.3 sites, or `--mdf-json` |
| Network aliases normalise to CAIP-2 for that comparison: a `chainId` on the entry first, then the legacy alias table (`base`, `base-sepolia`, …) | same |
| `access: "token"` requires `auth.endpoint`; price summary agrees with `accepts[]`; 402 is `no-store`; `X-MDF-Version` present | same, MDF 0.3 sites |
| x402 v1 / MDF 0.2 shape: normalised and reported as legacy (failure only if the site declares MDF 0.3.x) | same |
| `PAYMENT-RESPONSE` present and conformant on a captured paid 200 | `--paid-response` |

Warnings never fail a run.

---

## Vendored upstream

Schemas and the per-network asset table are vendored, never fetched at runtime.
Every file, its source commit and its sha256: `src/vendor/SOURCES.md`.

---

## Authors

**Gary Walker** / [BitCryptic™](https://bitcryptic.com)  
**Graham Hall** / [Slepner](https://slepner.com.au)

---

## License

MIT
