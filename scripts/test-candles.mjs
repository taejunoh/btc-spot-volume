// Runs the page's own date and candle code and checks it against three bugs that shipped:
// daily dates a day early west of UTC, HTX/Bithumb candles in the wrong UTC bucket,
// and Bithumb losing its oldest candles. Exits 1 on any failure.
// Runs daily from .github/workflows/healthcheck.yml. Run locally: node scripts/test-candles.mjs [path-to-html]

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SITE = process.env.SITE_URL || 'https://btc-spot-volume.vercel.app';
const html = readFileSync(process.argv[2] || fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const NOW = Math.floor(Date.now() / 1000);

// The page calls its proxy with relative URLs, which Node can't resolve.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => realFetch(typeof url === 'string' && url.startsWith('/') ? SITE + url : url, opts);

// Slice the page's source between two markers, so the test can't drift from a copy of it.
function slice(from, to) {
  const a = html.indexOf(from);
  if (a < 0) throw new Error(`marker not found in page: ${from}`);
  const b = html.indexOf(to, a);
  if (b < 0) throw new Error(`marker not found in page: ${to}`);
  return html.slice(a, b);
}

const { fetchers, TF, EXCHANGES, N } = new Function(
  `const t = k => k, LANG = 'en';\n${slice('const N = 300;', '// ---------- state ----------')}\nreturn { fetchers, TF, EXCHANGES, N };`,
)();
const formatting = new Function('state',
  `${slice('// ---------- formatting ----------', '// ---------- data loading ----------')}\nreturn { fmtTime, tzShift };`,
);

// ---------- dates (offline) ----------
function checkDates() {
  const errors = [];
  const instant = Date.UTC(2026, 11, 3) / 1000;
  const original = process.env.TZ;
  for (const zone of ['America/New_York', 'UTC', 'Asia/Seoul']) {
    process.env.TZ = zone;
    // tzShift is computed when the slice is evaluated, so evaluate once per zone.
    const { fmtTime, tzShift } = formatting({ tf: '1d', unit: 'btc' });
    const label = fmtTime(instant);
    const chart = new Date((instant + tzShift) * 1000).toISOString().slice(0, 10);
    if (label !== '2026-12-03') errors.push(`${zone} 1d: fmtTime gave ${label}, expected 2026-12-03`);
    if (chart !== '2026-12-03') errors.push(`${zone} 1d: chart date is ${chart}, expected 2026-12-03`);
  }
  process.env.TZ = 'America/New_York';
  const hourly = formatting({ tf: '1h', unit: 'btc' }).fmtTime(instant);
  if (hourly !== '2026-12-02 19:00') errors.push(`America/New_York 1h: fmtTime gave ${hourly}, expected 2026-12-02 19:00`);
  if (original === undefined) delete process.env.TZ;
  else process.env.TZ = original;
  return errors;
}

// ---------- projection (offline) ----------
function checkProjection() {
  const errors = [];
  const { projectClose, blendProfiles, hourlyProfile } = new Function(
    `${slice('// ---------- projection ----------', '// ---------- derived series ----------')}\nreturn { projectClose, blendProfiles, hourlyProfile };`,
  )();
  // Written so that NaN and null fail too.
  const near = (label, got, expected, tolerance = 0.01) => {
    if (!(typeof got === 'number' && Math.abs(got - expected) <= tolerance)) errors.push(`${label}: got ${got}, expected ${expected}`);
  };
  const P = [...Array(12).fill(0.03), 0.04, 0.06, 0.12, 0.10, ...Array(8).fill(0.04)];
  const day = Date.UTC(2026, 11, 3) / 1000;
  const at = (h, m = 0, s = 0) => day + h * 3600 + m * 60 + s;
  const run = (start, sec, now, total, prev, profile = P, count = 20) =>
    projectClose({ total, prev: Array(count).fill(prev), profile, start, sec, now });

  near('1d', run(day, 86400, at(10), 41046, 24563), 117175.03);
  near('1d, no profile', run(day, 86400, at(10), 41046, 24563, null), 98510.40);
  near('1d, 19 candles', run(day, 86400, at(10), 41046, 24563, P, 19), 98510.40);
  near('4h', run(at(12), 14400, at(13, 30), 1000, 3000), 4903.41);
  near('1h', run(at(14), 3600, at(14, 6), 100, 500), 1321.43);
  near('15m at open', run(at(14), 900, at(14), 0, 200), 631.58);
  near('1d past close', run(day, 86400, at(24, 1), 777, 24563), 777);
  near('15m, 9 s in, no profile', run(at(14), 900, at(14, 0, 9), 10, 200, null), 333.33);

  const blend = blendProfiles([{ profile: P, weight: 300 }, { profile: null, weight: 100 }]);
  near('blend hour 0', blend?.[0], 0.032917, 1e-6);
  near('blend hour 14', blend?.[14], 0.100417, 1e-6);

  // n full days before `day` with hour 14 at 3x, plus some of today's hours, which must be ignored.
  const candles = n => [
    ...Array.from({ length: n * 24 }, (_, i) => [day - n * 86400 + i * 3600, i % 24 === 14 ? 3 : 1]),
    ...Array.from({ length: 23 }, (_, h) => [at(h), h === 0 ? 1000 : 1]),
  ];
  near('hourlyProfile hour 14', hourlyProfile(candles(6), 5, 40, day)?.[14], 3 / 26, 1e-6);
  const short = hourlyProfile(candles(4), 5, 40, day);
  if (short !== null) errors.push(`hourlyProfile with 4 days: got ${short}, expected null`);
  return errors;
}

// ---------- live data ----------
const iso = t => new Date(t * 1000).toISOString();

// Retry once, so a blip doesn't send an email.
async function fetchRows(id, market, tf) {
  try {
    return await fetchers[id](market, TF[tf]);
  } catch {
    await new Promise(r => setTimeout(r, 3000));
    return fetchers[id](market, TF[tf]);
  }
}

// Bucket candles as the page does.
function bucket(rows, sec) {
  const vol = new Map();
  for (const row of rows) {
    const t = Math.floor(row[0] / sec) * sec;
    vol.set(t, (vol.get(t) || 0) + row[1]);
  }
  return vol;
}

const sumRange = (vol, from, to) => [...vol].reduce((a, [t, v]) => t >= from && t < to ? a + v : a, 0);

function compare(errors, where, label, got, hourly) {
  if (got === 0 && hourly === 0) return;
  // Written so that NaN (a changed response shape) fails too.
  if (!(Math.abs(got - hourly) <= 0.01 * hourly)) errors.push(`${where}: ${label} ${got.toFixed(4)} BTC vs 1h ${hourly.toFixed(4)} BTC`);
}

// Requests for one exchange run one after another, to respect its rate limits.
async function checkExchange(ex) {
  const errors = [];
  for (const [i, market] of ex.markets.entries()) {
    const vol = {};
    // Only the first market needs 15m, for the history check.
    for (const tf of i === 0 ? ['15m', '1h', '4h', '1d'] : ['1h', '4h', '1d']) {
      try {
        vol[tf] = bucket(await fetchRows(ex.id, market, tf), TF[tf].sec);
      } catch (e) {
        errors.push(`${ex.en} ${market} ${tf}: fetch failed: ${e.message}`);
      }
    }

    // Totals: 4h and 1d must agree with 1h over the same span.
    if (vol['1h']) {
      const today = Math.floor(NOW / 86400) * 86400;
      for (let k = 3; k >= 1; k--) {
        const from = today - k * 86400, to = from + 86400;
        const hourly = sumRange(vol['1h'], from, to);
        const where = `${ex.en} ${market} day ${iso(from).slice(0, 10)}`;
        if (vol['1d']) compare(errors, where, '1d', sumRange(vol['1d'], from, to), hourly);
        if (vol['4h']) compare(errors, where, '4h sum', sumRange(vol['4h'], from, to), hourly);
      }
      if (vol['4h']) {
        const current = Math.floor(NOW / 14400) * 14400;
        for (let k = 6; k >= 1; k--) {
          const from = current - k * 14400;
          compare(errors, `${ex.en} ${market} 4h ${iso(from).slice(0, 16)}Z`, '4h', sumRange(vol['4h'], from, from + 14400), sumRange(vol['1h'], from, from + 14400));
        }
      }
    }

    // History: the chart must be filled from about N candles ago up to now.
    if (i !== 0) continue;
    for (const [tf, v] of Object.entries(vol)) {
      const sec = TF[tf].sec;
      const where = `${ex.en} ${market} ${tf}`;
      if (!v.size) { errors.push(`${where}: no candles`); continue; }
      const times = [...v.keys()];
      const oldest = Math.min(...times), newest = Math.max(...times);
      // 15 candles of slack covers real outages (Bithumb was down 5h on 2026-11-22).
      const maxOldest = NOW - (N - 15) * sec;
      if (oldest > maxOldest) errors.push(`${where}: history starts ${iso(oldest)}, expected ${iso(maxOldest)} or earlier (${times.length} candles)`);
      const minNewest = Math.floor(NOW / sec) * sec - sec;
      if (newest < minNewest) errors.push(`${where}: newest candle is ${iso(newest)}, expected ${iso(minNewest)} or later`);
    }
  }
  return { name: ex.en, errors };
}

function report({ name, errors }, detail) {
  console.log(`${errors.length ? 'FAIL' : 'ok  '} ${name.padEnd(9)} ${errors.length ? `${errors.length} problem(s)` : detail}`);
  for (const e of errors) console.log(`       ${e}`);
}

// Dates run first and alone, because they change process.env.TZ.
const dates = { name: 'dates', errors: checkDates() };
const projection = { name: 'projection', errors: checkProjection() };
const results = await Promise.all(EXCHANGES.map(checkExchange));

report(dates, 'UTC days keep their date in New York, UTC and Seoul');
report(projection, 'closing volume, profile blend and hourly profile match the backtested numbers');
for (const r of results) report(r, 'totals and history match');
const failed = results.filter(r => r.errors.length);
console.log(`\n${failed.length ? `${failed.length} of ${results.length} exchanges failed` : `all ${results.length} exchanges ok`}, dates ${dates.errors.length ? 'failed' : 'ok'}, projection ${projection.errors.length ? 'failed' : 'ok'}`);
process.exit(failed.length || dates.errors.length || projection.errors.length ? 1 : 0);
