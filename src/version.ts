/**
 * version.ts — the one place the validator's version lives.
 *
 * `--version` and the User-Agent both read it. They drifted once (the UA still
 * said 0.2.0 after the 0.3.0 release), which makes a site operator's log show a
 * validator that does not exist.
 */
export const VERSION = "0.3.0";
