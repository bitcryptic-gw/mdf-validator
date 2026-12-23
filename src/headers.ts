/**
 * headers.ts — the network side: fetch a site, probe content and 402s, and
 * hand the responses to the pure evaluator.
 *
 * Two lessons from the 2026-11-08 interop run are baked in:
 *   - nothing here is gated on `/mdf.json` parsing (finding B1). A third-party
 *     x402 site with no MDF document is still checked.
 *   - 402 URLs are discovered from several sources (finding B2), including
 *     `/.well-known/x402`, which is what a non-MDF publisher actually serves.
 */

import type { ValidationResult } from "./result.ts";
import { fail, info, pass, warn } from "./result.ts";
import { priceEntryForPath } from "./mdf.ts";
import { specMajorOf } from "./schemas.ts";
import type { SpecMajor } from "./schemas.ts";
import { discoverPricedUrls } from "./discovery.ts";
import type { ProbeTarget } from "./discovery.ts";
import { evaluate402Response } from "./evaluate.ts";
import {
  DEFAULT_MAX_PROBES,
  isMetadataPath,
  parseLlmsEntries,
  stripUrlsAndLinkTargets,
} from "./discovery.ts";
import { USER_AGENT } from "./user-agent.ts";
import { withRequestHeaders } from "./request.ts";
import { extensionSignal, headerSignal, llmsSignal } from "./mdf-signal.ts";
import type { MdfSignal } from "./mdf-signal.ts";

const REQUIRED_HEADERS = ["x-mdf-version"] as const;
const EXPECTED_CONTENT_TYPE = "text/markdown";

/** How many free-content candidates one run may try. */
export const MAX_FREE_CANDIDATES = 3;

const NON_PAGE_EXTENSIONS = new Set([
  "json", "jsonl", "ndjson", "xml", "rss", "atom", "csv", "txt", "pdf", "zip",
  "png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "avif", "bmp", "tif", "tiff", "heic",
  "mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "opus",
  "mp4", "webm", "mov", "m4v", "avi", "mkv", "ogv", "3gp",
]);

function hasNonPageExtension(path: string): boolean {
  const match = /\.([a-z0-9]+)$/i.exec(path);
  return !!match && NON_PAGE_EXTENSIONS.has(match[1]!.toLowerCase());
}

/** Parse a Vary header as a case-insensitive token list; `*` is not `Accept`. */
export function varyIncludesAccept(value: string | null): boolean {
  if (!value) return false;
  return value
    .split(",")
    .some((token) => token.trim().toLowerCase() === "accept");
}

export interface HeaderCheckOptions {
  /** Extra priced URLs from `--priced-url`. */
  pricedUrls?: string[];
  mdfMajor?: SpecMajor;
  /** True when /mdf.json parsed and passed schema validation. */
  mdfDocValid?: boolean;
  maxProbes?: number;
  /** True when the operator passed `--max-probes` explicitly. */
  maxProbesExplicit?: boolean;
  /** Minimum gap between 402 probes, in milliseconds. Polite when probing someone else's site. */
  delayMs?: number;
  /**
   * Collected evidence that the target is an MDF site. The CLI uses it to
   * decide the severity of a missing /mdf.json; it never gates a check.
   */
  signalSink?: (signal: MdfSignal) => void;
}

async function fetchText(url: string, timeout: number): Promise<string | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const res = await fetch(url, { headers: withRequestHeaders({ "User-Agent": USER_AGENT }), signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

/** Is the price entry for this path free (no rails, or a zero 0.2 amount)? */
function isFreePath(path: string, mdfDoc: Record<string, unknown> | null): boolean {
  const entry = priceEntryForPath(path, mdfDoc);
  if (!entry) return false;
  return entry.rails.length === 0;
}

async function probeHeaderSignal(url: string, timeout: number): Promise<MdfSignal | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const res = await fetch(url, {
      headers: withRequestHeaders({ Accept: "text/markdown, text/html;q=0.9", "User-Agent": USER_AGENT }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    return headerSignal(res.headers, url);
  } catch {
    return null;
  }
}

export async function checkHeaders(
  baseUrl: string,
  mdfDoc: Record<string, unknown> | null,
  timeout: number,
  opts: HeaderCheckOptions = {}
): Promise<ValidationResult[]> {
  const results: ValidationResult[] = [];
  const mdfDocValid = opts.mdfDocValid ?? false;
  const mdfMajor = opts.mdfMajor ?? specMajorOf(mdfDoc?.mdf_version);
  const llmsText = await fetchText(`${baseUrl}/llms.txt`, timeout);
  const llmsEntries = llmsText ? parseLlmsEntries(baseUrl, llmsText) : [];
  const llmsSeen = llmsSignal(llmsText, `${baseUrl}/llms.txt`);
  if (llmsSeen) opts.signalSink?.(llmsSeen);

  // With no /mdf.json there is no pricing map, so nothing tells us which URL is
  // free and the free-content probe would be skipped — taking the chance to see
  // `X-MDF-Version` with it. Probe the root for a signal only: the result is
  // not reported as a header check, so a paid root does not produce noise.
  if (!mdfDoc) {
    const rootSignal = await probeHeaderSignal(`${baseUrl}/`, timeout);
    if (rootSignal) opts.signalSink?.(rootSignal);
  }

  // --- free-content header checks -----------------------------------------
  const freeUrls = freeCandidates(baseUrl, llmsEntries, mdfDoc);

  if (freeUrls.length === 0) {
    results.push(
      warn(
        `${baseUrl} (headers check)`,
        llmsEntries.length === 0
          ? "no /llms.txt and no free default — skipped free-content header checks (site may be fully priced)"
          : "no free content URL found in /llms.txt or pricing — skipped free-content header checks"
      )
    );
  } else {
    results.push(
      ...(await probeFreeCandidates(
        baseUrl,
        freeUrls,
        timeout,
        opts.delayMs ?? 0,
        opts.signalSink
      ))
    );
  }

  // --- 402 discovery + evaluation -----------------------------------------
  const { targets, notes } = await discoverPricedUrls({
    baseUrl,
    mdfDoc,
    mdfDocValid,
    llmsText,
    explicit: opts.pricedUrls ?? [],
    timeout,
    maxProbes: opts.maxProbes ?? DEFAULT_MAX_PROBES,
    maxProbesExplicit: opts.maxProbesExplicit ?? false,
  });
  results.push(...notes);

  if (targets.length === 0) {
    results.push(
      pass(
        `${baseUrl} (402 check)`,
        "skipped — discovery found no priced URL (--priced-url, /.well-known/x402, mdf.json pricing, /llms.txt note)"
      )
    );
  } else {
    results.push(
      info(
        `${baseUrl} (402 discovery)`,
        `${targets.length} priced URL${targets.length === 1 ? "" : "s"}: ` +
          targets
            .map((t) => {
              try {
                return `${new URL(t.url).pathname} [${t.source}]`;
              } catch {
                return `${t.url} [${t.source}]`;
              }
            })
            .join(", ")
      )
    );

    const gap = opts.delayMs ?? 0;
    for (const [i, target] of targets.entries()) {
      if (i > 0 && gap > 0) await new Promise((r) => setTimeout(r, gap));
      results.push(
        ...(await probePricedUrl(
          target,
          timeout,
          mdfDoc,
          mdfDocValid,
          mdfMajor,
          opts.signalSink
        ))
      );
    }
  }

  return results;
}

/**
 * Ordered free-content probe URLs: free /llms.txt entries (in file order),
 * then `/` if it is free and not already listed. Metadata paths and non-page
 * extensions are dropped; entries whose title/note says JSON or API move to
 * the back rather than being dropped, because an "API guide" can be a page.
 */
function freeCandidates(
  baseUrl: string,
  llmsEntries: Array<{ url: string; line: string }>,
  mdfDoc: Record<string, unknown> | null
): string[] {
  if (!mdfDoc) return [];
  const listed = new Set<string>();
  const entries: Array<{ url: string; deprioritized: boolean }> = [];

  for (const entry of llmsEntries) {
    let path: string;
    try {
      path = new URL(entry.url).pathname;
    } catch {
      continue;
    }
    listed.add(path);
    if (!isFreePath(path, mdfDoc)) continue;
    if (isMetadataPath(path) || hasNonPageExtension(path)) continue;
    const text = stripUrlsAndLinkTargets(entry.line);
    entries.push({ url: entry.url, deprioritized: /\b(?:JSON|API)\b/i.test(text) });
  }

  if (isFreePath("/", mdfDoc) && !listed.has("/")) {
    entries.push({ url: `${baseUrl.replace(/\/+$/, "")}/`, deprioritized: false });
  }

  return [
    ...entries.filter((e) => !e.deprioritized),
    ...entries.filter((e) => e.deprioritized),
  ].map((e) => e.url);
}

async function probeFreeCandidates(
  baseUrl: string,
  urls: string[],
  timeout: number,
  gapMs: number,
  signalSink?: (signal: MdfSignal) => void
): Promise<ValidationResult[]> {
  const attempts: Array<{ url: string; reason: string }> = [];
  const limit = Math.min(urls.length, MAX_FREE_CANDIDATES);

  for (let i = 0; i < limit; i++) {
    if (i > 0 && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
    const url = urls[i]!;

    let res: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      res = await fetch(url, {
        headers: withRequestHeaders({ Accept: "text/markdown, text/html;q=0.9", "User-Agent": USER_AGENT }),
        signal: controller.signal,
      });
      clearTimeout(timer);
    } catch (err: any) {
      attempts.push({
        url,
        reason: err?.name === "AbortError" ? "timed out" : "network error",
      });
      continue;
    }

    const seen = headerSignal(res.headers, url);
    if (seen) signalSink?.(seen);

    if (res.status !== 200) {
      attempts.push({ url, reason: `HTTP ${res.status}` });
      continue;
    }

    const rawType = res.headers.get("content-type") ?? "";
    const mediaType = rawType.split(";")[0]!.trim().toLowerCase();

    if (mediaType === EXPECTED_CONTENT_TYPE) {
      const out: ValidationResult[] = [pass(`${url} Content-Type`, "text/markdown ✓")];
      for (const header of REQUIRED_HEADERS) {
        const val = res.headers.get(header);
        out.push(
          val !== null
            ? pass(`${url} ${header}`, val)
            : fail(`${url} ${header}`, "missing")
        );
      }
      return out;
    }

    if (mediaType === "text/html") {
      if (varyIncludesAccept(res.headers.get("vary"))) {
        return [
          fail(
            `${url} Content-Type`,
            `claims to negotiate markdown (Vary: Accept) but served ${rawType || "text/html"}`
          ),
        ];
      }
      attempts.push({
        url,
        reason: "HTTP 200, text/html without Vary: Accept — no markdown variant for this URL",
      });
      continue;
    }

    attempts.push({
      url,
      reason: `HTTP 200, ${rawType || "(no content-type)"} — not a markdown page`,
    });
  }

  return [
    warn(
      `${baseUrl} (free content)`,
      `couldn't confirm markdown negotiation — tried ${attempts
        .map((a) => `${a.url} (${a.reason})`)
        .join("; ")}`
    ),
  ];
}

async function probePricedUrl(
  target: ProbeTarget,
  timeout: number,
  mdfDoc: Record<string, unknown> | null,
  mdfDocValid: boolean,
  mdfMajor: SpecMajor,
  signalSink?: (signal: MdfSignal) => void
): Promise<ValidationResult[]> {
  const label = `${target.url} (402, ${target.source})`;

  let res: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    res = await fetch(target.url, {
      headers: withRequestHeaders({ Accept: "text/markdown, text/html;q=0.9", "User-Agent": USER_AGENT }),
      signal: controller.signal,
    });
    clearTimeout(timer);
  } catch (err: any) {
    return [
      warn(label, err?.name === "AbortError" ? "timed out — inconclusive" : "fetch failed — inconclusive"),
    ];
  }

  if (res.status !== 402) {
    if (res.status !== 200) {
      return [warn(label, `returned HTTP ${res.status}, not 402 — no offer to validate`)];
    }
    if (target.source === "/llms.txt note") {
      return [
        warn(
          label,
          "served content with HTTP 200 and no 402 — inferred from an /llms.txt note, not declared as priced"
        ),
      ];
    }
    if (target.source === "/.well-known/x402" && mdfDocValid && mdfDoc) {
      let path: string | null = null;
      try {
        path = new URL(target.url).pathname;
      } catch {
        /* treat as not declared free */
      }
      if (path !== null && isFreePath(path, mdfDoc)) {
        return [
          warn(
            label,
            "served content with HTTP 200 and no 402 — /.well-known/x402 lists it as priced, but a valid /mdf.json declares it free (the two documents contradict each other)"
          ),
        ];
      }
    }
    return [
      fail(
        label,
        "served content with HTTP 200 and no 402 — payment gate not enforced for a URL the site advertises as priced"
      ),
    ];
  }

  const raw = await res.text();
  let body: unknown = null;
  let bodyError: string | null = null;
  try {
    body = JSON.parse(raw);
  } catch {
    bodyError = raw.trim() === "" ? "body is empty" : "body is not valid JSON";
  }

  const headerSeen = headerSignal(res.headers, target.url);
  if (headerSeen) signalSink?.(headerSeen);
  const extensionSeen = extensionSignal(body, target.url);
  if (extensionSeen) signalSink?.(extensionSeen);

  return evaluate402Response({
    url: target.url,
    body,
    bodyError,
    headers: res.headers,
    mdfDoc,
    mdfMajor,
    path: new URL(target.url).pathname,
  });
}
