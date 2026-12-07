/**
 * request.ts — extra request headers, applied to every fetch the validator makes.
 *
 * Why a module-level set rather than another parameter: the validator fetches
 * from six places (the capability document, /llms.txt, the free-content probe,
 * every discovered 402, and the two discovery helpers). A caller that needs a
 * header on all of them — a staging gate that routes on one, for example —
 * would otherwise have to thread it through every signature, and a future call
 * site would silently miss it. One setter, one place to test.
 *
 * `--header` is the CLI's only caller. Headers are merged *last*, so an operator
 * can override a default; overriding `Accept` changes what an MDF check sees,
 * which the README warns about.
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
