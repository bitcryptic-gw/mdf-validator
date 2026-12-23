/**
 * regression.test.ts — end-to-end regression tests for the 0.3.1 false-positive
 * fixes (#74, #84, #70). Every test drives the real CLI against a local server
 * so exit codes, warnings and request logs are real.
 */

import { test, expect, afterAll } from "bun:test";
import { llmsNoteSaysPaid } from "./discovery.ts";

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
  requests: Array<{ path: string; gate: string }>;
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
  const requests: Array<{ path: string; gate: string }> = [];
  let base = "";
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({ path: url.pathname, gate: req.headers.get("x-gate") ?? "" });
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
