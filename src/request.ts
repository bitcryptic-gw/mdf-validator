/**
 * request.ts — extra request headers and pacing, applied to every fetch the
 * validator makes.
 *
 * Why a module-level set rather than another parameter: the validator fetches
 * from six places (the capability document, /llms.txt, the free-content probe,
 * every discovered 402, and the two discovery helpers). A caller that needs a
 * header on all of them — a staging gate that routes on one, for example —
 * would otherwise have to thread it through every signature, and a future call
 * site would silently miss it. One setter, one place to test. The same applies
 * to `--delay`: one shared pacer in `pacedFetch` covers every request in a run.
 *
 * `--header` and `--delay` are the CLI's callers. Headers are merged *last*, so
 * an operator can override a default; overriding `Accept` changes what an MDF
 * check sees, which the README warns about.
 */

export interface ExtraHeader {
  name: string;
  value: string;
}

/** RFC 9110 `token`: the only characters a header field name may contain. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

let extra: readonly ExtraHeader[] = [];

/**
 * Parse one `--header` argument: `"Name: value"`.
 *
 * The value is trimmed but otherwise taken literally. CR, LF and NUL are
 * refused outright: a header that can inject a second header is not a header,
 * and the CLI is often pointed at URLs an operator copied from somewhere else.
 */
export function parseHeaderArg(raw: string): ExtraHeader {
  const at = raw.indexOf(":");
  if (at <= 0) throw new Error(`expected "Name: value", got ${JSON.stringify(raw)}`);
  const name = raw.slice(0, at).trim();
  const value = raw.slice(at + 1).trim();
  if (!HEADER_NAME.test(name)) throw new Error(`invalid header name ${JSON.stringify(name)}`);
  if (value === "") throw new Error(`header ${name} has an empty value`);
  if (/[\r\n\0]/.test(value)) throw new Error(`header ${name} contains a control character`);
  return { name, value };
}

/** Install the headers every request will carry. Called once, before any check. */
export function setExtraHeaders(headers: readonly ExtraHeader[]): void {
  extra = headers.map((h) => ({ ...h }));
}

/** The headers currently installed (tests read this; nothing else needs to). */
export function getExtraHeaders(): readonly ExtraHeader[] {
  return extra;
}

/**
 * Merge the installed headers into a request's base headers.
 *
 * Names are matched case-insensitively, so `--header "accept: ..."` replaces
 * the built-in `Accept` rather than sending both.
 */
export function withRequestHeaders(base: Record<string, string>): Record<string, string> {
  if (extra.length === 0) return base;
  const out: Record<string, string> = {};
  const keyFor = new Map<string, string>();
  for (const [name, value] of Object.entries(base)) {
    out[name] = value;
    keyFor.set(name.toLowerCase(), name);
  }
  for (const header of extra) {
    const existing = keyFor.get(header.name.toLowerCase());
    if (existing) {
      out[existing] = header.value;
    } else {
      out[header.name] = header.value;
      keyFor.set(header.name.toLowerCase(), header.name);
    }
  }
  return out;
}

let requestDelayMs = 0;
let lastRequestStartedAt: number | null = null;

interface RequestPacerState {
  delayMs: number;
  lastStartedAt: number | null;
}

function capturePacer(): RequestPacerState {
  return { delayMs: requestDelayMs, lastStartedAt: lastRequestStartedAt };
}

function restorePacer(state: RequestPacerState): void {
  requestDelayMs = state.delayMs;
  lastRequestStartedAt = state.lastStartedAt;
}

/**
 * Install the minimum gap between starts of consecutive requests, in
 * milliseconds. Resets the previous-request clock so a new run's first request
 * never waits on anything from an earlier one.
 */
export function setRequestDelay(ms: number): void {
  requestDelayMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  lastRequestStartedAt = null;
}

/**
 * Run `fn` with a scoped delay, restoring the previous pacer state afterwards.
 * Used by programmatic `checkHeaders({ delayMs })` callers so state cannot leak
 * into a later run or test.
 */
export async function withRequestDelay<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const previous = capturePacer();
  setRequestDelay(ms);
  try {
    return await fn();
  } finally {
    restorePacer(previous);
  }
}

async function waitForRequestSlot(): Promise<void> {
  if (requestDelayMs > 0 && lastRequestStartedAt !== null) {
    const wait = lastRequestStartedAt + requestDelayMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  // Measure the next gap from this request's start, not from response
  // completion: a slow response must not add extra waiting.
  lastRequestStartedAt = Date.now();
}

/**
 * The one fetch path for validator requests. Waits for the shared request
 * slot *before* starting the abort timer, so a `--delay` longer than `--timeout`
 * does not consume the timeout.
 */
export async function pacedFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  timeoutMs = 10000
): Promise<Response> {
  await waitForRequestSlot();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
