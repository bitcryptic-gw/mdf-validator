/**
 * regression.test.ts — end-to-end regression tests for the 0.3.1 false-positive
 * fixes (#74, #84, #70). Every test drives the real CLI against a local server
 * so exit codes, warnings and request logs are real.
 */

import { test, expect, afterAll } from "bun:test";
import { llmsNoteSaysPaid } from "./discovery.ts";
import { checkHeaders } from "./headers.ts";

const servers: Array<{ stop: (force?: boolean) => void }> = [];
afterAll(() => servers.forEach((s) => s.stop(true)));

interface Route {
  status?: number;
  contentType?: string;
  body?: string;
  headers?: Record<string, string>;
}

type RouteValue = Route | ((req: Request, base: string) => Response | Promise<Response>);
type Routes = Record<string, RouteValue>;

interface Site {
  base: string;
  requests: Array<{ path: string; gate: string; startedAt: number }>;
}

const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

const json = (o: unknown, headers?: Record<string, string>): Route => ({
  status: 200,
  contentType: "application/json",
  body: JSON.stringify(o),
  headers,
});

const md = (body = "# Page\n", headers?: Record<string, string>): Route => ({
  status: 200,
  contentType: "text/markdown; charset=utf-8",
  body,
  headers: { "X-MDF-Version": "1", ...(headers ?? {}) },
});

const html = (body = "<!doctype html><html><body>page</body></html>", headers?: Record<string, string>): Route => ({
  status: 200,
  contentType: "text/html; charset=utf-8",
  body,
  headers,
});

const txt = (body: string): Route => ({
  status: 200,
  contentType: "text/plain; charset=utf-8",
  body,
});

function freeMdf(extra: Record<string, unknown> = {}): Route {
  return json({
    mdf_version: "0.3.1",
    site: "{{base}}",
    pricing: { default: { rails: [] } },
    ...extra,
  });
}

function pricedMdf(sections: Record<string, unknown>): Route {
  return json({
    mdf_version: "0.3.1",
    site: "{{base}}",
    pricing: { default: { rails: [] }, sections },
  });
}

const pricedSection = {
  rails: [
    {
      scheme: "exact",
      network: "eip155:84532",
      asset: USDC_BASE_SEPOLIA,
      amount: "1000",
    },
  ],
};

function startSite(routes: Routes): Site {
  const requests: Array<{ path: string; gate: string; startedAt: number }> = [];
  let base = "";
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({
        path: url.pathname,
        gate: req.headers.get("x-gate") ?? "",
        startedAt: Date.now(),
      });
      const route = routes[url.pathname];
      if (!route) return new Response("not found", { status: 404 });
      if (typeof route === "function") return route(req, base);
      const body = (route.body ?? "").replaceAll("{{base}}", base);
      return new Response(body, {
        status: route.status ?? 200,
        headers: {
          "content-type": route.contentType ?? "text/plain; charset=utf-8",
          ...(route.headers ?? {}),
        },
      });
    },
  });
  servers.push(server);
  base = `http://127.0.0.1:${server.port}`;
  return { base, requests };
}

async function runCli(base: string, extra: string[] = []): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, "run", "src/index.ts", ...extra, base],
    cwd: `${import.meta.dir}/..`,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out: `${stdout}${stderr}` };
}

async function runCliRaw(args: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, "run", "src/index.ts", ...args],
    cwd: `${import.meta.dir}/..`,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out: `${stdout}${stderr}` };
}

function warnLines(out: string): string[] {
  return out.split("\n").filter((l) => l.startsWith("⚠️"));
}

// ---------------------------------------------------------------------------
// Part A — #84: only a valid /mdf.json is authoritative, notes are a guess
// ---------------------------------------------------------------------------

test("#84: free-only site with a valid /mdf.json and an x402 description is clean", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Docs]({{base}}/docs) — now on x402 v2 with Lightning and USDC\n"),
    "/docs": md("# Docs\n"),
  });
  const { code, out } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(0);
  expect(out).toContain("checks passed");
  expect(out).not.toContain("warnings");
  expect(out).not.toContain("failed");
  expect(out).not.toContain("/docs (402, /llms.txt note)");
  expect(site.requests.filter((r) => r.path === "/docs").length).toBe(1);
});

test("#84: a schema-invalid /mdf.json does not switch off the /llms.txt note source", async () => {
  const site = startSite({
    // pricing:{} fails the schema (missing default), but the document parsed.
    "/mdf.json": json({ mdf_version: "0.3.1", site: "{{base}}", pricing: {} }),
    "/llms.txt": txt("- [Docs]({{base}}/docs) ; 0.003 USDC, HTTP 402\n"),
    "/docs": md("# Docs\n"),
  });
  const { out } = await runCli(site.base, ["--check-headers"]);
  expect(out).toContain("/docs (402, /llms.txt note)");
  expect(out).toContain("inferred from an /llms.txt note");
  expect(out).not.toContain("payment gate not enforced");
  expect(out).toContain("schema validation failed");
});

test("#84: no /mdf.json, note says HTTP 402, page returns 200 -> warning, exit 0", async () => {
  const site = startSite({
    "/mdf.json": { status: 404, body: "not found" },
    "/llms.txt": txt("- [Guide]({{base}}/guide) ; HTTP 402\n"),
    "/guide": md("# Guide\n"),
    "/": html(),
  });
  const { code, out } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(0);
  expect(out).toContain("/guide (402, /llms.txt note)");
  expect(out).toContain("inferred from an /llms.txt note");
  expect(out).not.toContain("payment gate not enforced");
});

test("#84: no /mdf.json, /.well-known/x402 lists /a, a note says paid -> only /a probed", async () => {
  const site = startSite({
    "/mdf.json": { status: 404, body: "not found" },
    "/llms.txt": txt("- [Free]({{base}}/free) ; paid\n"),
    "/.well-known/x402": json({ resources: [{ resource: "/a" }] }),
    "/a": { status: 404, body: "not found" },
    "/free": md("# Free\n"),
    "/": html(),
  });
  await runCli(site.base, ["--check-headers"]);
  const paths = site.requests.map((r) => r.path);
  expect(paths).toContain("/a");
  expect(paths).not.toContain("/free");
});

test("#84: /.well-known/x402 prices a path /mdf.json declares free -> warn naming both", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Home]({{base}}/home)\n"),
    "/home": md("# Home\n", { "X-MDF-Version": "1" }),
    "/.well-known/x402": json({ resources: [{ resource: "/free" }] }),
    "/free": md("# Free\n"),
  });
  const { code, out } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(0);
  expect(out).toContain("/free (402, /.well-known/x402)");
  expect(out).toContain("/.well-known/x402");
  expect(out).toContain("/mdf.json");
  expect(out).toContain("contradict");
  expect(out).not.toContain("payment gate not enforced");
});

test("#84: a section priced in /mdf.json that returns 200 still fails", async () => {
  const site = startSite({
    "/mdf.json": pricedMdf({ "/premium": pricedSection }),
    "/llms.txt": txt("- [Docs]({{base}}/docs)\n- [Premium]({{base}}/premium)\n"),
    "/docs": md("# Docs\n"),
    "/premium": md("# Paid\n"),
  });
  const { code, out } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(1);
  expect(out).toContain("payment gate not enforced");
});

test("#84: --priced-url returning 200 still fails", async () => {
  const site = startSite({
    "/mdf.json": { status: 404, body: "not found" },
    "/paid": md("# Paid\n"),
  });
  const { code, out } = await runCliRaw([
    "--priced-url",
    `${site.base}/paid`,
    site.base,
  ]);
  expect(code).toBe(1);
  expect(out).toContain("payment gate not enforced");
});

// ---------------------------------------------------------------------------
// Part B — #74: ordered free-content candidates
// ---------------------------------------------------------------------------

test("#74: first free entry is a .json feed, second is markdown -> clean, feed never requested", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt(
      "- [Live feed]({{base}}/feed.json) — updated every 30 seconds\n- [Docs]({{base}}/docs)\n"
    ),
    "/feed.json": json({ live: true }),
    "/docs": md("# Docs\n"),
  });
  const { code, out } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(0);
  expect(out).not.toContain("warnings");
  expect(out).not.toContain("failed");
  expect(site.requests.map((r) => r.path)).not.toContain("/feed.json");
});

test("#74: entries titled/noted JSON or API move to the back, not dropped", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt(
      "- [API guide]({{base}}/api-guide) — how to call it\n- [Docs]({{base}}/docs)\n"
    ),
    "/api-guide": md("# API guide\n"),
    "/docs": md("# Docs\n"),
  });
  const { code, out } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(0);
  expect(out).not.toContain("warnings");
  const paths = site.requests.map((r) => r.path);
  expect(paths).toContain("/docs");
  expect(paths).not.toContain("/api-guide");
});

test("#74: first entry / serves HTML without Vary: Accept, next negotiates -> clean", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Home]({{base}}/)\n- [Docs]({{base}}/docs)\n"),
    "/": html(),
    "/docs": md("# Docs\n"),
  });
  const { code, out } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(0);
  expect(out).not.toContain("warnings");
  expect(out).not.toContain("failed");
  const paths = site.requests.map((r) => r.path);
  expect(paths).toContain("/");
  expect(paths).toContain("/docs");
});

test("#74: HTML with Vary: Accept fails on Content-Type (claims negotiation)", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Home]({{base}}/)\n"),
    "/": html(undefined, { Vary: "Accept" }),
  });
  const { code, out } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(1);
  expect(out).toContain("claims to negotiate markdown");
  expect(out).toContain("Vary: Accept");
});

test("#74: HTML with only Vary: Accept-Encoding falls through", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Home]({{base}}/)\n- [Docs]({{base}}/docs)\n"),
    "/": html(undefined, { Vary: "Accept-Encoding" }),
    "/docs": md("# Docs\n"),
  });
  const { code, out } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(0);
  expect(out).not.toContain("warnings");
  expect(out).not.toContain("claims to negotiate");
});

test("#74: markdown without X-MDF-Version still fails", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Docs]({{base}}/docs)\n"),
    "/docs": { status: 200, contentType: "text/markdown; charset=utf-8", body: "# Docs\n" },
  });
  const { code, out } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(1);
  expect(out).toContain("/docs x-mdf-version");
  expect(out).toContain("missing");
});

test("#74: nothing negotiates -> exactly one warn, at most 3 attempts from 10 candidates", async () => {
  const entries = Array.from({ length: 10 }, (_, i) => `- [Page ${i + 1}]({{base}}/p${i + 1})`).join("\n");
  const routes: Routes = {
    "/mdf.json": freeMdf(),
    "/llms.txt": txt(entries + "\n"),
  };
  for (let i = 1; i <= 10; i++) routes[`/p${i}`] = html();
  const site = startSite(routes);

  const { code, out } = await runCli(site.base, ["--check-headers", "--json"]);
  expect(code).toBe(0);
  const parsed = JSON.parse(out);
  expect(parsed.summary.warned).toBe(1);
  expect(parsed.summary.failed).toBe(0);
  const warnings = parsed.checks.filter((c: any) => !c.pass && c.level === "warn");
  expect(warnings.length).toBe(1);
  expect(warnings[0].message).toContain("couldn't confirm markdown negotiation");
  expect(warnings[0].message).toContain("/p1");
  expect(warnings[0].message).toContain("/p2");
  expect(warnings[0].message).toContain("/p3");

  const paths = site.requests.map((r) => r.path);
  expect(paths).toContain("/p1");
  expect(paths).toContain("/p2");
  expect(paths).toContain("/p3");
  expect(paths).not.toContain("/p4");
});

test("#74: --header reaches every free-content attempt", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Home]({{base}}/)\n- [Docs]({{base}}/docs)\n"),
    "/": html(),
    "/docs": md("# Docs\n"),
  });
  const { code, out } = await runCli(site.base, [
    "--check-headers",
    "--header",
    "X-Gate: preflight-v1",
  ]);
  expect(code).toBe(0);
  expect(out).not.toContain("warnings");
  const freeAttempts = site.requests.filter((r) => r.path === "/" || r.path === "/docs");
  expect(freeAttempts.map((r) => r.path)).toEqual(["/", "/docs"]);
  expect(freeAttempts.every((r) => r.gate === "preflight-v1")).toBe(true);
  expect(site.requests.every((r) => r.gate === "preflight-v1")).toBe(true);
});

// ---------------------------------------------------------------------------
// Part C — #70: --max-probes
// ---------------------------------------------------------------------------

test("#70: --max-probes rejects every invalid form with exit 1", async () => {
  for (const args of [
    ["--max-probes", "5abc", "https://example.invalid"],
    ["--max-probes", "1.5", "https://example.invalid"],
    ["--max-probes", "0", "https://example.invalid"],
    ["--max-probes", "101", "https://example.invalid"],
    ["--max-probes", "-1", "https://example.invalid"],
    ["--max-probes", "abc", "https://example.invalid"],
    ["--max-probes"],
  ]) {
    const { code, out } = await runCliRaw(args);
    expect({ args, code }).toEqual({ args, code: 1 });
    expect(out).toContain("--max-probes");
    expect(out).toContain("whole number from 1 to 100");
  }
});

test("#70: --max-probes caps 402 probes, keeps --priced-url first, and logs the cap at info", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Home]({{base}}/home)\n"),
    "/home": md("# Home\n"),
    "/.well-known/x402": json({
      resources: [{ resource: "/a" }, { resource: "/b" }, { resource: "/c" }],
    }),
    "/paid": { status: 404, body: "not found" },
    "/a": { status: 404, body: "not found" },
    "/b": { status: 404, body: "not found" },
    "/c": { status: 404, body: "not found" },
  });
  const { code, out } = await runCliRaw([
    "--max-probes",
    "2",
    "--priced-url",
    `${site.base}/paid`,
    "--json",
    site.base,
  ]);
  expect(code).toBe(0);
  const parsed = JSON.parse(out);
  const paths = site.requests.map((r) => r.path);
  expect(paths).toContain("/paid");
  expect(paths).toContain("/a");
  expect(paths).not.toContain("/b");
  expect(paths).not.toContain("/c");

  const cap = parsed.checks.find(
    (c: any) => c.label.includes("(402 discovery)") && c.message.includes("probing the first 2")
  );
  expect(cap).toBeDefined();
  expect(cap.level).toBe("info");
  expect(cap.pass).toBe(true);
});

test("#70: the cap warning stays a warning by default", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Home]({{base}}/home)\n"),
    "/home": md("# Home\n"),
    "/.well-known/x402": json({
      resources: [{ resource: "/a" }, { resource: "/b" }, { resource: "/c" }],
    }),
    "/a": { status: 404, body: "not found" },
    "/b": { status: 404, body: "not found" },
    "/c": { status: 404, body: "not found" },
  });
  const results = await checkHeaders(site.base, JSON.parse((freeMdf().body ?? "{}").replaceAll("{{base}}", site.base)), 5000, {
    mdfDocValid: true,
    maxProbes: 2,
  });
  const cap = results.find(
    (r) => r.label.includes("(402 discovery)") && r.message.includes("probing the first 2")
  );
  expect(cap?.level).toBe("warn");
  expect(cap?.pass).toBe(false);
});

test("#70: --max-probes implies --check-headers", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Docs]({{base}}/docs)\n"),
    "/docs": md("# Docs\n"),
  });
  const { code, out } = await runCliRaw(["--max-probes", "1", site.base]);
  expect(code).toBe(0);
  expect(out).not.toContain("warnings");
  const paths = site.requests.map((r) => r.path);
  expect(paths).toContain("/llms.txt");
  expect(paths).toContain("/docs");
});

test("#70: --delay applies between free-content attempts too", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Home]({{base}}/)\n- [Docs]({{base}}/docs)\n"),
    "/": html(),
    "/docs": md("# Docs\n"),
  });
  const mdfDoc = JSON.parse((freeMdf().body ?? "{}").replaceAll("{{base}}", site.base));
  const started = Date.now();
  const results = await checkHeaders(site.base, mdfDoc, 5000, {
    mdfDocValid: true,
    delayMs: 150,
    maxProbes: 1,
  });
  const elapsed = Date.now() - started;
  expect(results.filter((r) => !r.pass && r.level === "error")).toEqual([]);
  expect(site.requests.map((r) => r.path)).toEqual(expect.arrayContaining(["/", "/docs"]));
  expect(elapsed).toBeGreaterThanOrEqual(120);
});

// ---------------------------------------------------------------------------
// --delay: pace every consecutive request start in a run
// ---------------------------------------------------------------------------

function expectPaced(site: Site, minGap = 180): void {
  const times = site.requests.map((r) => r.startedAt);
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!;
    expect(gap).toBeGreaterThanOrEqual(minGap);
  }
}

test("--delay paces every consecutive request, with a /mdf.json", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Free]({{base}}/free)\n"),
    "/free": md("# Free\n"),
    "/.well-known/x402": json({
      resources: [{ resource: "/paid1" }, { resource: "/paid2" }],
    }),
    "/paid1": { status: 404, body: "not found" },
    "/paid2": { status: 404, body: "not found" },
  });
  const { code } = await runCli(site.base, ["--check-headers", "--delay", "200", "--max-probes", "2"]);
  expect(code).toBe(0);
  expect(site.requests.map((r) => r.path)).toEqual([
    "/mdf.json",
    "/llms.txt",
    "/free",
    "/.well-known/x402",
    "/paid1",
    "/paid2",
  ]);
  expectPaced(site);
});

test("--delay paces every consecutive request, without a /mdf.json", async () => {
  const site = startSite({
    "/mdf.json": { status: 404, body: "not found" },
    "/llms.txt": txt("- [Home]({{base}}/)\n"),
    "/": html(),
    "/.well-known/x402": json({
      resources: [{ resource: "/paid1" }, { resource: "/paid2" }],
    }),
    "/paid1": { status: 404, body: "not found" },
    "/paid2": { status: 404, body: "not found" },
  });
  const { code } = await runCli(site.base, ["--check-headers", "--delay", "200", "--max-probes", "2"]);
  expect(code).toBe(0);
  expect(site.requests.map((r) => r.path)).toEqual([
    "/mdf.json",
    "/llms.txt",
    "/",
    "/.well-known/x402",
    "/paid1",
    "/paid2",
  ]);
  expectPaced(site);
});

test("--delay longer than --timeout does not cause timeouts", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Docs]({{base}}/docs)\n"),
    "/docs": md("# Docs\n"),
  });
  const { code, out } = await runCli(site.base, [
    "--check-headers",
    "--delay",
    "300",
    "--timeout",
    "150",
  ]);
  expect(code).toBe(0);
  expect(out).not.toContain("timed out");
  expect(out).not.toContain("failed");
  expect(site.requests.map((r) => r.path)).toEqual([
    "/mdf.json",
    "/llms.txt",
    "/docs",
    "/.well-known/x402",
  ]);
  expectPaced(site, 280);
});

test("no --delay adds no wait, and checkHeaders delayMs does not leak", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Docs]({{base}}/docs)\n"),
    "/docs": md("# Docs\n"),
    "/.well-known/x402": json({ resources: [] }),
  });
  const mdfDoc = JSON.parse((freeMdf().body ?? "{}").replaceAll("{{base}}", site.base));

  // Programmatic delayMs works.
  site.requests.length = 0;
  await checkHeaders(site.base, mdfDoc, 5000, { mdfDocValid: true, delayMs: 250, maxProbes: 1 });
  expect(site.requests.map((r) => r.path)).toEqual(["/llms.txt", "/docs", "/.well-known/x402"]);
  expectPaced(site, 230);

  // A subsequent run without delayMs must not inherit the 250 ms pacer.
  site.requests.length = 0;
  const started = Date.now();
  await checkHeaders(site.base, mdfDoc, 5000, { mdfDocValid: true, maxProbes: 1 });
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(150);
  const times = site.requests.map((r) => r.startedAt);
  expect(times[times.length - 1]! - times[0]!).toBeLessThan(150);
});

test("no --delay on the CLI adds no wait", async () => {
  const site = startSite({
    "/mdf.json": freeMdf(),
    "/llms.txt": txt("- [Docs]({{base}}/docs)\n"),
    "/docs": md("# Docs\n"),
  });
  const { code } = await runCli(site.base, ["--check-headers"]);
  expect(code).toBe(0);
  const times = site.requests.map((r) => r.startedAt);
  const span = times[times.length - 1]! - times[0]!;
  expect(span).toBeLessThan(150);
});

test("llmsNoteSaysPaid: tighter heuristic table", () => {
  const cases: Array<[string, boolean]> = [
    ["- [Home](https://example.com/docs) — now on x402 v2 with Lightning and USDC", false],
    ["- [Report](https://example.com/monad/x402/network) — network statistics", false],
    ["- [x402](https://example.com/monad/x402/) neutral description", false],
    ["- [Guide](https://example.com/guide) — 0.003 USDC, HTTP 402", true],
    ["- [Premium](https://example.com/premium) ; paid", true],
    ["- [Premium](https://example.com/premium) ; priced", true],
    ["- [Guide](https://example.com/guide) — pay 0.01 USDC via x402", true],
    ["- [Guide](https://example.com/guide) — $0.01 via x402", true],
    ["- [Guide](https://example.com/guide) — 1 sat on x402", true],
    ["- [Guide](https://example.com/guide) — x402 v2 with no amount", false],
    ["- [Guide](https://example.com/guide) — standalone 402 token", true],
    ["- [Guide](https://example.com/guide) — 1402 views", false],
    ["- [Guide](https://example.com/guide) — pure x402", false],
  ];
  for (const [line, expected] of cases) {
    expect({ line, paid: llmsNoteSaysPaid(line) }).toEqual({ line, paid: expected });
  }
});
