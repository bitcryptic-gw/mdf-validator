// MDF #121 Happy Eyeballs reachability probe.
// One process = one Node version + one flag mode (set by the workflow).
// Runs 50 fresh-connection HTTPS requests per target, 200 ms apart.
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';
import fs from 'node:fs';

const TARGETS = [
  { name: 'mdf-demo', url: 'https://mdf-demo.bitcryptic.com/health' },
  { name: 'markdownfirst', url: 'https://markdownfirst.com/' },
  { name: 'x402tip', url: 'https://x402tip.me/health' },
  { name: 'blog', url: 'https://blog.bitcryptic.com/' },
];

const CONTROL = { name: 'control-sydney-test-ipv6', url: 'https://ds.sydney.test-ipv6.com/' };

const SAMPLES = 50;
const SPACING_MS = 200;
const REQUEST_TIMEOUT_MS = 10_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isDualStack(url) {
  const host = new URL(url).hostname;
  try {
    const addrs = await dns.lookup(host, { all: true });
    const has4 = addrs.some((a) => a.family === 4);
    const has6 = addrs.some((a) => a.family === 6);
    return { host, has4, has6, addresses: addrs.map((a) => `${a.address} (v${a.family})`) };
  } catch (err) {
    return { host, has4: false, has6: false, error: err.code || err.message };
  }
}

function familyOf(err) {
  if (err && typeof err.address === 'string') {
    const n = net.isIP(err.address);
    if (n === 4) return 4;
    if (n === 6) return 6;
  }
  const msg = err && err.message ? err.message : '';
  const m4 = msg.match(/\b(\d{1,3}(?:\.\d{1,3}){3}):\d+\b/);
  if (m4) return 4;
  const m6 = msg.match(/\b([0-9a-fA-F:]{2,}:[0-9a-fA-F:.]*):\d+\b/);
  if (m6) return 6;
  return null;
}

function describeError(err) {
  if (!err) return null;
  const out = {
    code: err.code || null,
    message: String(err.message || err).slice(0, 200),
    family: familyOf(err),
  };
  if (Array.isArray(err.errors) && err.errors.length) {
    out.inner = err.errors.map((e) => ({
      code: e && e.code ? e.code : null,
      address: e && e.address ? e.address : null,
      family: familyOf(e),
      message: e ? String(e.message || e).slice(0, 200) : null,
    }));
  }
  return out;
}

function oneRequest(url) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    let settled = false;
    const finish = (rec) => {
      if (settled) return;
      settled = true;
      resolve(rec);
    };
    let req;
    try {
      req = https.request(
        url,
        {
          method: 'GET',
          agent: false, // fresh TCP connection every request
          headers: { 'user-agent': 'mdf-121-happy-eyeballs-probe' },
        },
        (res) => {
          const totalMs = Number(process.hrtime.bigint() - start) / 1e6;
          // Drain without keeping the body: status is all we record.
          res.resume();
          res.on('end', () => {
            finish({
              ok: true,
              status: res.statusCode,
              total_ms: Math.round(totalMs * 10) / 10,
            });
          });
          res.on('error', (err) => {
            finish({
              ok: false,
              status: res.statusCode ?? null,
              total_ms: Math.round(totalMs * 10) / 10,
              error: describeError(err),
            });
          });
        }
      );
    } catch (err) {
      finish({
        ok: false,
        status: null,
        total_ms: Math.round(Number(process.hrtime.bigint() - start) / 1e6 * 10) / 10,
        error: describeError(err),
      });
      return;
    }

    const timer = setTimeout(() => {
      const e = new Error(`probe overall timeout after ${REQUEST_TIMEOUT_MS} ms`);
      e.code = 'PROBE_TIMEOUT';
      try {
        req.destroy(e);
      } catch {}
      finish({
        ok: false,
        status: null,
        total_ms: Math.round(Number(process.hrtime.bigint() - start) / 1e6 * 10) / 10,
        error: describeError(e),
      });
    }, REQUEST_TIMEOUT_MS);

    req.on('error', (err) => {
      clearTimeout(timer);
      finish({
        ok: false,
        status: null,
        total_ms: Math.round(Number(process.hrtime.bigint() - start) / 1e6 * 10) / 10,
        error: describeError(err),
      });
    });
    req.on('response', () => clearTimeout(timer));
    req.on('close', () => clearTimeout(timer));
    req.end();
  });
}

function summarize(records) {
  const total = records.length;
  const failed = records.filter((r) => !r.ok);
  const durations = records.map((r) => r.total_ms).sort((a, b) => a - b);
  const errCodes = {};
  const innerCodes = {};
  let failuresWithInner = 0;
  for (const f of failed) {
    const c = f.error && f.error.code ? f.error.code : 'UNKNOWN';
    errCodes[c] = (errCodes[c] || 0) + 1;
    if (f.error && Array.isArray(f.error.inner) && f.error.inner.length) {
      failuresWithInner++;
      const seen = new Set();
      for (const ie of f.error.inner) {
        const key = `${ie.code || 'UNKNOWN'}/v${ie.family ?? '?'}`;
        if (!seen.has(key)) {
          innerCodes[key] = (innerCodes[key] || 0) + 1;
          seen.add(key);
        }
      }
    }
  }
  return {
    total,
    ok: total - failed.length,
    failed: failed.length,
    failure_rate: total ? Number((failed.length / total).toFixed(3)) : null,
    p50_ms: durations.length ? durations[Math.floor(durations.length / 2)] : null,
    max_ms: durations.length ? durations[durations.length - 1] : null,
    error_codes: errCodes,
    inner_error_codes: innerCodes,
    failures_with_inner_aggregate: failuresWithInner,
  };
}

function detectMode() {
  const argv = process.argv.slice(2);
  const flag = argv.find((a) => a.startsWith('--network-family-autoselection-attempt-timeout')) || null;
  const off = argv.includes('--no-network-family-autoselection');
  let def = null;
  let timeout = null;
  try {
    if (typeof net.getDefaultAutoSelectFamily === 'function') def = net.getDefaultAutoSelectFamily();
    if (typeof net.getDefaultAutoSelectFamilyAttemptTimeout === 'function')
      timeout = net.getDefaultAutoSelectFamilyAttemptTimeout();
  } catch {}
  return { flag, no_autoselect_flag: off, autoSelectFamily: def, attemptTimeout: timeout };
}

async function main() {
  const modeLabel = process.env.PROBE_MODE || 'default';
  const targets = [...TARGETS];
  const controlInfo = await isDualStack(CONTROL.url);
  if (controlInfo.has4 && controlInfo.has6) {
    targets.push(CONTROL);
  } else {
    console.log(
      `CONTROL_SKIPPED ${JSON.stringify(controlInfo)} — control does not resolve both A and AAAA`
    );
  }

  const meta = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    mode: modeLabel,
    execArgv: process.execArgv,
    detected: detectMode(),
    samples_per_target: SAMPLES,
    spacing_ms: SPACING_MS,
    request_timeout_ms: REQUEST_TIMEOUT_MS,
    control: controlInfo,
    targets: targets.map((t) => t.name),
  };
  console.log(`PROBE_META ${JSON.stringify(meta)}`);

  const results = {};
  for (const t of targets) {
    const records = [];
    let lastStart = 0;
    for (let i = 0; i < SAMPLES; i++) {
      const now = Date.now();
      const wait = lastStart ? Math.max(0, SPACING_MS - (now - lastStart)) : 0;
      if (wait > 0) await sleep(wait);
      lastStart = Date.now();
      const rec = await oneRequest(t.url);
      rec.i = i;
      records.push(rec);
      if (rec.ok) {
        console.log(`REQ ${modeLabel} ${t.name} #${i} ok ${rec.status} ${rec.total_ms}ms`);
      } else {
        console.log(
          `REQ ${modeLabel} ${t.name} #${i} FAIL ${rec.status ?? '-'} ${rec.total_ms}ms ${JSON.stringify(rec.error)}`
        );
      }
    }
    results[t.name] = { url: t.url, summary: summarize(records), records };
    console.log(`SUMMARY ${modeLabel} ${t.name} ${JSON.stringify(results[t.name].summary)}`);
  }

  const outFile = process.env.PROBE_OUT || `probe-${process.version.replace(/^v/, '')}-${modeLabel}.json`;
  fs.writeFileSync(outFile, JSON.stringify({ meta, results }, null, 2));
  console.log(`WROTE ${outFile}`);
}

main().catch((err) => {
  console.error('FATAL', err);
  process.exit(1);
});
