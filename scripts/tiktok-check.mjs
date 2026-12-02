// Parser + refresh contract for the TikTok follower count on GET /api/content.
//   node scripts/tiktok-check.mjs
// Covers: statsV2 exact count over rounded stats.followerCount, username check,
// last good value kept on a failed refresh, /api/content still returns the
// cached records/events/products when TikTok errors, and a live profile fetch.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.CONTENT_REFRESH = 'off';

const { initContent, handleContent, parseTikTokFollowers, refreshTikTok, tiktokPayload } = await import('../server/content.mjs');

let failures = 0;
let passes = 0;
function check(cond, name, detail) {
  if (cond) {
    passes += 1;
    console.log(`ok  ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL  ${name}${detail !== undefined ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  }
}

function page({ uniqueId = 'recklessravesbelfast', statsV2 = '17479', stats = 17500, omitStatsV2 = false, extra = '' } = {}) {
  const userInfo = {
    user: { uniqueId },
    stats: { followerCount: stats },
  };
  if (!omitStatsV2) userInfo.statsV2 = { followerCount: statsV2 };
  const data = { __DEFAULT_SCOPE__: { 'webapp.user-detail': { userInfo } } };
  return `<!doctype html><html><body>${extra}<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">${JSON.stringify(data)}</script></body></html>`;
}

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const APP_UA = 'Mozilla/5.0 (compatible; RecklessRavesApp/1.0; +https://www.recklessraves.co.uk)';

check(parseTikTokFollowers(page()) === 17479, 'statsV2.followerCount string wins over rounded stats.followerCount');
check(parseTikTokFollowers(page({ omitStatsV2: true, stats: 17500 })) === 17500, 'falls back to stats.followerCount when statsV2 is missing');
check(parseTikTokFollowers(page({ uniqueId: 'someoneelse', statsV2: '999' })) === null, 'rejects a different uniqueId');
check(parseTikTokFollowers(page({ uniqueId: 'RecklessRavesBelfast', statsV2: '17479' })) === 17479, 'uniqueId comparison is case-insensitive');
check(parseTikTokFollowers('<html>challenge</html>') === null, 'missing rehydration script returns null');
check(parseTikTokFollowers('<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{not json}</script>') === null, 'invalid JSON returns null');
check(parseTikTokFollowers(page({ statsV2: 'nope', stats: 'also-nope' })) === null, 'non-numeric counts return null');
check(parseTikTokFollowers(page({ statsV2: '-1' })) === null, 'negative counts return null');
check(parseTikTokFollowers('') === null, 'empty html returns null');
check(parseTikTokFollowers(null) === null, 'null html returns null');

const realFetch = globalThis.fetch;
const fetchCalls = [];
let fetchImpl = async () => { throw new Error('no fetch impl'); };
globalThis.fetch = async (url, opts = {}) => {
  fetchCalls.push({ url: String(url), opts });
  return fetchImpl(url, opts);
};

fetchImpl = async () => new Response(page({ statsV2: '17479', stats: 17500 }), { status: 200, headers: { 'Content-Type': 'text/html' } });
await refreshTikTok();
check(tiktokPayload().username === 'recklessravesbelfast' && tiktokPayload().followers_count === 17479, 'refreshTikTok stores the exact statsV2 count', tiktokPayload());
const ua = fetchCalls[0] && fetchCalls[0].opts && fetchCalls[0].opts.headers && fetchCalls[0].opts.headers['User-Agent'];
check(ua === BROWSER_UA, 'TikTok request uses the desktop browser User-Agent');
check(ua !== APP_UA, 'TikTok request does not use the global RecklessRavesApp User-Agent');
check(fetchCalls[0] && fetchCalls[0].url === 'https://www.tiktok.com/@recklessravesbelfast', 'TikTok request hits the live profile URL');

fetchImpl = async () => { throw new Error('blocked'); };
const beforeFail = tiktokPayload().followers_count;
await refreshTikTok();
check(tiktokPayload().followers_count === beforeFail && beforeFail === 17479, 'fetch throw keeps the last good followers_count');

fetchImpl = async () => new Response('nope', { status: 403 });
await refreshTikTok();
check(tiktokPayload().followers_count === 17479, 'HTTP 403 keeps the last good followers_count');

fetchImpl = async () => new Response('<html>captcha</html>', { status: 200 });
await refreshTikTok();
check(tiktokPayload().followers_count === 17479, 'unparseable 200 HTML keeps the last good followers_count');

const dir = mkdtempSync(path.join(os.tmpdir(), 'tiktok-check-'));
try {
  writeFileSync(path.join(dir, 'content.json'), JSON.stringify({
    updatedAt: '2026-12-02T00:00:00.000Z',
    records: [{ id: 'r1', title: 'TEST RECORD' }],
    events: [{ id: 'e1', title: 'TEST EVENT' }],
    products: [{ id: 'p1', title: 'TEST PRODUCT' }],
    status: { records: { ok: true }, events: { ok: true }, products: { ok: true } },
  }));
  initContent(dir);

  fetchImpl = async () => { throw new Error('blocked'); };
  await refreshTikTok();

  let captured = null;
  const res = { setHeader() {} };
  await handleContent({}, res, (_res, status, payload) => { captured = { status, payload }; });
  check(captured && captured.status === 200 && captured.payload.ok === true, 'handleContent still returns 200 after a TikTok failure');
  check(captured && captured.payload.records && captured.payload.records[0] && captured.payload.records[0].id === 'r1', 'records survive a TikTok failure');
  check(captured && captured.payload.events && captured.payload.events[0] && captured.payload.events[0].id === 'e1', 'events survive a TikTok failure');
  check(captured && captured.payload.products && captured.payload.products[0] && captured.payload.products[0].id === 'p1', 'products survive a TikTok failure');
  check(captured && captured.payload.tiktok && captured.payload.tiktok.username === 'recklessravesbelfast' && captured.payload.tiktok.followers_count === 17479, 'tiktok field is present with the last good count', captured && captured.payload.tiktok);
  check(captured && captured.payload.instagram && captured.payload.instagram.username === 'reckless.raves', 'instagram field is still present alongside tiktok');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

globalThis.fetch = realFetch;
let liveCount = null;
let liveError = null;
let liveStatus = null;
try {
  const res = await fetch('https://www.tiktok.com/@recklessravesbelfast', {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(8000),
  });
  liveStatus = res.status;
  if (!res.ok) throw new Error(String(res.status));
  liveCount = parseTikTokFollowers(await res.text());
} catch (error) {
  liveError = error instanceof Error ? error.message : String(error);
}

if (liveCount != null) {
  check(Number.isInteger(liveCount) && liveCount >= 0, `live fetch parsed followers_count=${liveCount}`);
  console.log(`live followers_count ${liveCount}`);
} else {
  failures += 1;
  console.error(`FAIL  live TikTok fetch/parse (status=${liveStatus}, error=${liveError || 'parse returned null'})`);
  console.error('      TikTok may have blocked this box IP; parser unit tests above still stand.');
}

console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
