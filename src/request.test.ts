/**
 * request.ts — the extra-header mechanism behind `--header`.
 *
 * The value of these tests is the refusal cases: a header that injects a second
 * one, an empty value, or a name with a space must stop the run before it makes
 * a single request.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  getExtraHeaders,
  parseHeaderArg,
  setExtraHeaders,
  withRequestHeaders,
} from "./request.ts";

afterEach(() => setExtraHeaders([]));

describe("parseHeaderArg", () => {
  test("splits on the first colon and trims both sides", () => {
    expect(parseHeaderArg("X-Gate: preflight-v1")).toEqual({
      name: "X-Gate",
      value: "preflight-v1",
    });
    expect(parseHeaderArg("  Authorization  :  Bearer abc  ")).toEqual({
      name: "Authorization",
      value: "Bearer abc",
    });
    // A colon inside the value is part of the value.
    expect(parseHeaderArg("X-Url: https://example.com:8443/x")).toEqual({
      name: "X-Url",
      value: "https://example.com:8443/x",
    });
  });

  test("refuses anything that is not a single valid header", () => {
    for (const bad of [
      "NoColon",
      ": value",
      "Bad Name: value",
      "X-Gate: ",
      "X-Gate:",
      "X-Gate: a\r\nInjected: yes",
      "X-Gate: a\nInjected: yes",
      "X-Gate: a\0b",
    ]) {
      expect(() => parseHeaderArg(bad)).toThrow();
    }
  });
});

describe("withRequestHeaders", () => {
  test("no extras means the base object is passed through untouched", () => {
    const base = { Accept: "application/json" };
    expect(withRequestHeaders(base)).toBe(base);
  });

  test("extras are added and can override a default case-insensitively", () => {
    setExtraHeaders([
      { name: "X-Gate", value: "preflight-v1" },
      { name: "accept", value: "text/markdown" },
    ]);
    expect(withRequestHeaders({ Accept: "application/json", "User-Agent": "ua" })).toEqual({
      Accept: "text/markdown",
      "User-Agent": "ua",
      "X-Gate": "preflight-v1",
    });
  });

  test("setting headers copies them; later mutation of the caller's array is not seen", () => {
    const list = [{ name: "X-Gate", value: "one" }];
    setExtraHeaders(list);
    list[0]!.value = "two";
    expect(getExtraHeaders()).toEqual([{ name: "X-Gate", value: "one" }]);
  });
});
