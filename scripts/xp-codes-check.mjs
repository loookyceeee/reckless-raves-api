// Checks crew XP expansion phase 1 (`rcx` ENTER CODE + sticker scans) against a local server.
//   node scripts/xp-codes-check.mjs
// Same process, temp DATA_DIR, no network. Time is faked through setXpCodesClock().
// Covers: XP_CODES_LIVE off (403 XP_CODES_OFF, testers only, rows test:true), admin list loading
// (key required, validation, plan XP by kind / tier, story 24 h expiry), redeem errors (EMPTY, INVALID,
// USED, NOT_ACTIVE, EXPIRED, CAP_WEEK, CAP_YEAR, WEEKLY_SLOT_USED, RATE), once per email, over-cap not
// consumed, London ISO week + calendar year rollover, LEGENDARY weekly overflow, sticker link parsing,
// the /crew/s/<id> page + AASA, CORS preflight, export (admin key) and no emails in fan payloads.
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataDir = mkdtempSync(path.join(tmpdir(), 'rr-xp-codes-'));
const adminKey = 'test-admin-key-xp-codes-0123456789';
process.env.DATA_DIR = dataDir;
process.env.HOST = '127.0.0.1';
process.env.AUTH_SECRET = 'test-auth-secret-xp-codes';
process.env.OAUTH_ADMIN_KEY = adminKey;
process.env.XP_CODES_LIVE = '0';
process.env.XP_CODES_TEST_EMAILS = 'tester@example.com';
for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_DRIVE_FOLDER_ID', 'XP_SHEET_ID', 'CREW_RESET_ID', 'CREW_CODES', 'CREW_CODES_LOADED', 'CREW_CODES_LIVE', 'BEHOLD_FEED_URL', 'NEXT_DROP', 'PIN_SETUP_LIVE', 'SOCIAL_LIVE']) {
  delete process.env[key];
}

let passes = 0;
let failures = 0;
function check(cond, label, extra) {
  if (cond) {
    passes += 1;
    console.log(`ok   ${label}`);
  } else {
    failures += 1;
    console.log(`FAIL ${label}${extra !== undefined ? ` :: ${typeof extra === 'string' ? extra.slice(0, 400) : JSON.stringify(extra).slice(0, 400)}` : ''}`);
  }
}
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const port = await freePort();
process.env.PORT = String(port);
const base = `http://127.0.0.1:${port}`;

const xp = await import(new URL('../server/xp-codes.mjs', import.meta.url));
// Wed 2 Dec 2026, 12:00 London (GMT).
let now = Date.parse('2026-12-02T12:00:00.000Z');
xp.setXpCodesClock(() => now);

/* ---------- unit: normalising + links ---------- */
check(xp.normalizeCode(' rcx-ab12 cd ') === 'RCXAB12CD', 'normalizeCode strips spaces / dashes, upper-cases');
const links = [
  ['https://go.recklessraves.co.uk/crew/s/belfast-001', 'belfast-001'],
  ['https://recklessraves.co.uk/crew/s/belfast-001', 'belfast-001'],
  ['https://reckless-raves-api-30is.onrender.com/crew/s/Belfast-001/?utm=x', 'belfast-001'],
  ['recklessraves://crew/s/leg-0001', 'leg-0001'],
  ['recklessraves:///crew/s/leg-0001', 'leg-0001'],
  ['https://x.com/crew/s/', null],
  ['https://x.com/crew/s/a/b', null],
  ['https://x.com/checkin/temple-008/sAAAAAAAAAAAAAAAAAAAAAA', null],
  ['javascript:alert(1)//crew/s/abc', null],
  ['', null],
];
check(xp.stickerUrl('belfast-001') === 'https://go.recklessraves.co.uk/crew/s/belfast-001', 'stickerUrl: canonical go.recklessraves.co.uk/crew/s/<id>');
for (const [input, want] of links) check(xp.parseStickerLink(input) === want, `sticker link ${input || '(empty)'} -> ${want}`, xp.parseStickerLink(input));

await import(new URL('../server/serve.mjs', import.meta.url));
{
  const deadline = Date.now() + 8000;
  for (;;) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {
      // not yet
    }
    if (Date.now() > deadline) {
      console.log('FAIL server did not start');
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

let ipSeq = 1;
async function api(method, pathname, { token, json, headers, ip } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'X-Forwarded-For': ip || `10.0.${Math.floor(ipSeq / 200)}.${ipSeq++ % 200}`,
      ...headers,
    },
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, text, headers: res.headers };
}
async function signIn(email) {
  const res = await api('POST', '/api/auth/request', { json: { email } });
  if (!res.body?.token) throw new Error(`sign in ${email}: ${res.status}`);
  return res.body.token;
}
const admin = { 'X-Admin-Key': adminKey };
const redeem = (token, code) => api('POST', '/api/xp/redeem', { token, json: { code } });
const sticker = (token, stickerId) => api('POST', '/api/xp/sticker', { token, json: { stickerId } });

const fan = await signIn('fan@example.com');
const tester = await signIn('tester@example.com');

/* ---------- admin lists ---------- */
{
  let res = await api('POST', '/api/xp/admin/codes', { json: { codes: [{ code: 'RCXNEWS01', kind: 'newsletter' }] } });
  check(res.status === 403 && res.body?.error === 'ADMIN', 'admin codes: no key -> 403 ADMIN', res.body);
  res = await api('POST', '/api/xp/admin/codes', { json: { codes: [{ code: 'RCXNEWS01' }] }, headers: { 'X-Admin-Key': 'wrong-key-wrong-key-wrong-key' } });
  check(res.status === 403, 'admin codes: wrong key -> 403');
  res = await api('POST', '/api/xp/admin/codes', { headers: admin, json: { codes: [{ code: 'CRW123', xp: 20 }, { code: 'RCXBIG01', xp: 500 }, { code: 'RCXKIND1', kind: 'follow' }, { code: 'RCXDATE1', xp: 20, startsAt: 'soon' }] } });
  check(res.status === 400 && res.body?.errors?.map((e) => e.error).join() === 'CODE_FORMAT,XP,KIND,DATE', 'admin codes: bad rows rejected, nothing loaded', res.body);
  res = await api('POST', '/api/xp/admin/codes', {
    headers: admin,
    json: {
      codes: [
        { code: 'rcx-news-w49', kind: 'newsletter', label: 'Newsletter wk 49' },
        { code: 'RCXNEWSW50', kind: 'newsletter', startsAt: '2026-12-07T00:00:00Z' },
        { code: 'RCXMOVIE01', kind: 'aftermovie' },
        { code: 'RCXSTORY01', kind: 'story', startsAt: '2026-12-02T10:00:00Z' },
        { code: 'RCXEGG0001', kind: 'egg' },
        { code: 'RCXEGG0002', kind: 'egg' },
        { code: 'RCXWAPP49', kind: 'whatsapp' },
        { code: 'RCXWAPP49B', kind: 'whatsapp' },
        { code: 'RCXLATER01', kind: 'egg', startsAt: '2026-12-20T00:00:00Z' },
        { code: 'RCXGONE01', kind: 'egg', expiresAt: '2026-12-01T00:00:00Z' },
        { code: 'RCXOFF0001', kind: 'egg', disabled: true },
      ],
    },
  });
  check(res.status === 200 && res.body?.added === 11, 'admin codes: 11 loaded', res.body);
  res = await api('POST', '/api/xp/admin/stickers', { headers: admin, json: { stickers: [{ id: 'bad id!', tier: 'COMMON' }, { id: 'c-1', tier: 'GOLD' }, { id: 'c-2', tier: 'COMMON', xp: 50 }] } });
  check(res.status === 400 && res.body?.errors?.map((e) => e.error).join() === 'ID_FORMAT,TIER,XP_NOT_TIER', 'admin stickers: bad rows rejected (XP must match tier)', res.body);
  res = await api('POST', '/api/xp/admin/stickers', {
    headers: admin,
    json: {
      stickers: [
        { id: 'belfast-001', tier: 'common', label: 'Cathedral Quarter' },
        { id: 'rare-001', tier: 'RARE' },
        { id: 'rare-002', tier: 'RARE' },
        { id: 'leg-0001', tier: 'LEGENDARY' },
        { id: 'leg-0002', tier: 'LEGENDARY' },
        { id: 'evt-nye', tier: 'EVENT', eventId: 'nye-2026', startsAt: '2026-12-31T20:00:00Z', endsAt: '2027-01-01T06:00:00Z' },
        { id: 'collab-001', tier: 'COLLAB' },
      ],
    },
  });
  check(res.status === 200 && res.body?.added === 7, 'admin stickers: 7 loaded', res.body);
  res = await api('GET', '/api/xp/admin/lists', { headers: admin });
  const egg = res.body?.codes?.find((c) => c.code === 'RCXEGG0001');
  const story = res.body?.codes?.find((c) => c.code === 'RCXSTORY01');
  const news = res.body?.codes?.find((c) => c.code === 'RCXNEWSW49');
  const leg = res.body?.stickers?.find((s) => s.id === 'leg-0001');
  check(egg?.xp === 30 && news?.xp === 20 && news?.label === 'NEWSLETTER WK 49', 'admin lists: plan XP by kind (egg 30, newsletter 20), normalised code + label');
  check(story?.expiresAt === '2026-12-03T10:00:00.000Z', 'admin lists: story code defaults to 24 h after start', story);
  check(leg?.xp === 80 && res.body?.stickers?.find((s) => s.id === 'belfast-001')?.tier === 'COMMON', 'admin lists: sticker XP from tier (LEGENDARY 80), tier upper-cased');
  check(leg?.url === 'https://go.recklessraves.co.uk/crew/s/leg-0001', 'admin lists: sticker url is the go. canonical link', leg);
}

/* ---------- flag off ---------- */
{
  let res = await api('GET', '/api/xp/status', { token: fan });
  check(res.status === 200 && res.body?.live === false, 'flag off: status live:false for a fan', res.body);
  res = await redeem(fan, 'RCXEGG0001');
  check(res.status === 403 && res.body?.error === 'XP_CODES_OFF', 'flag off: redeem -> 403 XP_CODES_OFF', res.body);
  res = await sticker(fan, 'belfast-001');
  check(res.status === 403 && res.body?.error === 'XP_CODES_OFF', 'flag off: sticker -> 403 XP_CODES_OFF', res.body);
  res = await api('GET', '/api/xp/status');
  check(res.status === 401 && res.body?.error === 'SESSION', 'no session -> 401 SESSION');
  res = await redeem(tester, 'RCXEGG0001');
  check(res.status === 200 && res.body?.xp === 30 && res.body?.test === true, 'flag off: tester redeems, row test:true', res.body);
  res = await redeem(tester, 'RCXEGG0001');
  check(res.status === 409 && res.body?.error === 'USED', 'tester: same code again -> USED', res.body);
  const exportRes = await api('GET', '/api/xp/export', { headers: admin });
  const rows = exportRes.text.trim().split('\n').map((line) => JSON.parse(line));
  check(rows.length === 1 && rows[0].test === true && rows[0].email === 'tester@example.com' && rows[0].xp === 30, 'export: one test row for the tester', rows);
}

process.env.XP_CODES_LIVE = '1';

/* ---------- codes: errors, caps, once per email ---------- */
{
  let res = await api('GET', '/api/xp/status', { token: fan });
  check(res.body?.live === true && res.body?.week?.left === 80 && res.body?.year?.left === 2000 && res.body?.week?.key === '2026-W49', 'live: status shows 80 / 2,000 left, London ISO week 2026-W49', res.body);
  res = await redeem(fan, '');
  check(res.status === 400 && res.body?.error === 'EMPTY', 'empty -> EMPTY');
  res = await redeem(fan, 'RCXNOPE99');
  check(res.status === 404 && res.body?.error === 'INVALID', 'unknown -> INVALID');
  res = await redeem(fan, 'crw-12345');
  check(res.status === 404 && res.body?.error === 'INVALID', 'crew-up crw code is not an rcx code -> INVALID');
  res = await redeem(fan, 'RCXOFF0001');
  check(res.body?.error === 'INVALID', 'disabled -> INVALID');
  res = await redeem(fan, 'RCXLATER01');
  check(res.status === 409 && res.body?.error === 'NOT_ACTIVE', 'before startsAt -> NOT_ACTIVE');
  res = await redeem(fan, 'RCXGONE01');
  check(res.status === 409 && res.body?.error === 'EXPIRED', 'after expiresAt -> EXPIRED');
  res = await redeem(fan, ' rcx-news-w49 ');
  check(res.status === 200 && res.body?.xp === 20 && res.body?.kind === 'newsletter' && res.body?.test === false && res.body?.week?.used === 20, 'newsletter code typed loosely -> +20, test:false', res.body);
  check(!JSON.stringify(res.body).includes('@'), 'redeem payload has no email');
  res = await redeem(fan, 'RCXNEWSW49');
  check(res.status === 409 && res.body?.error === 'USED', 'same code again -> USED');
  res = await redeem(tester, 'RCXNEWSW49');
  check(res.status === 200, 'another email can redeem the same code');
  res = await redeem(fan, 'RCXWAPP49');
  check(res.status === 200 && res.body?.xp === 40 && res.body?.week?.used === 60, 'whatsapp code -> +40 (60 this week)', res.body);
  res = await redeem(fan, 'RCXWAPP49B');
  check(res.status === 409 && res.body?.error === 'WEEKLY_SLOT_USED', 'second whatsapp code the same week -> WEEKLY_SLOT_USED', res.body);
  res = await redeem(fan, 'RCXEGG0001');
  check(res.status === 409 && res.body?.error === 'CAP_WEEK' && res.body?.week?.left === 20, 'egg 30 with 20 left -> CAP_WEEK, nothing granted', res.body);
  res = await redeem(fan, 'RCXSTORY01');
  check(res.status === 200 && res.body?.xp === 20 && res.body?.week?.left === 0, 'story 20 fits exactly -> week at 80', res.body);
  res = await sticker(fan, 'belfast-001');
  check(res.status === 409 && res.body?.error === 'CAP_WEEK', 'COMMON sticker at the weekly cap -> CAP_WEEK');
  res = await sticker(fan, 'leg-0001');
  check(res.status === 200 && res.body?.xp === 80 && res.body?.tier === 'LEGENDARY' && res.body?.week?.used === 160, 'LEGENDARY overflows the weekly cap -> +80 (160 this week)', res.body);
  res = await sticker(fan, 'leg-0001');
  check(res.status === 409 && res.body?.error === 'USED', 'same sticker again -> USED');

  // Story codes die after 24 h; the egg the fan could not afford stays redeemable next week.
  now = Date.parse('2026-12-06T23:30:00.000Z'); // Sun 6 Dec 23:30 London, still W49
  res = await redeem(fan, 'RCXEGG0001');
  check(res.body?.error === 'CAP_WEEK', 'Sunday 23:30 London is still the same ISO week');
  now = Date.parse('2026-12-07T00:05:00.000Z'); // Mon 7 Dec 00:05 London, W50
  res = await redeem(fan, 'RCXEGG0001');
  check(res.status === 200 && res.body?.week?.key === '2026-W50' && res.body?.week?.used === 30 && res.body?.year?.used === 190, 'new London week: the over-cap egg was not used up -> +30', res.body);
  res = await redeem(fan, 'RCXNEWSW50');
  check(res.status === 200, 'next week newsletter code -> ok (one per week)');
  res = await redeem(tester, 'RCXSTORY01');
  check(res.status === 409 && res.body?.error === 'EXPIRED', 'story code after 24 h -> EXPIRED', res.body);

  // Event sticker window.
  res = await sticker(fan, 'evt-nye');
  check(res.status === 409 && res.body?.error === 'NOT_ACTIVE', 'event sticker before its window -> NOT_ACTIVE');
  now = Date.parse('2026-12-31T23:00:00.000Z');
  res = await sticker(fan, 'evt-nye');
  check(res.status === 200 && res.body?.xp === 40 && res.body?.year?.key === '2026', 'event sticker on the night -> +40', res.body);
  now = Date.parse('2027-01-01T07:00:00.000Z');
  res = await sticker(tester, 'evt-nye');
  check(res.body?.error === 'EXPIRED', 'event sticker after its window -> EXPIRED');
}

/* ---------- yearly cap ---------- */
{
  // Fill 2027 for a fresh fan with one LEGENDARY per week until the 2,000 cap is the only blocker.
  const yearFan = await signIn('year@example.com');
  const stickers = Array.from({ length: 26 }, (_, i) => ({ id: `leg-y${String(i).padStart(2, '0')}`, tier: 'LEGENDARY' }));
  await api('POST', '/api/xp/admin/stickers', { headers: admin, json: { stickers } });
  let last = null;
  for (let i = 0; i < 25; i += 1) {
    now = Date.parse('2027-01-05T12:00:00.000Z') + i * 7 * 86400000;
    last = await sticker(yearFan, `leg-y${String(i).padStart(2, '0')}`);
  }
  check(last?.status === 200 && last.body?.year?.used === 2000 && last.body?.year?.left === 0, '25 LEGENDARY scans -> 2,000 for 2027', last?.body);
  now += 7 * 86400000;
  let res = await sticker(yearFan, 'leg-y25');
  check(res.status === 409 && res.body?.error === 'CAP_YEAR', '2,001+ in the calendar year -> CAP_YEAR', res.body);
  res = await redeem(yearFan, 'RCXEGG0002');
  check(res.body?.error === 'CAP_YEAR', 'codes stop at the yearly cap too');
  now = Date.parse('2028-01-01T00:30:00.000Z');
  res = await sticker(yearFan, 'leg-y25');
  check(res.status === 200 && res.body?.year?.key === '2028' && res.body?.year?.used === 80, 'new London calendar year -> caps reset, sticker still claimable', res.body);
}

/* ---------- rate limits ---------- */
{
  const rateFan = await signIn('rate@example.com');
  let res;
  for (let i = 0; i < 8; i += 1) res = await redeem(rateFan, `RCXWRONG${i}0`);
  check(res.body?.error === 'INVALID', '8 wrong codes -> INVALID each');
  res = await redeem(rateFan, 'RCXEGG0002');
  check(res.status === 429 && res.body?.error === 'RATE' && res.body?.retryAfterSeconds > 0, '9th attempt after 8 wrong codes -> 429 RATE with retryAfterSeconds', res.body);
  now += 16 * 60 * 1000;
  res = await redeem(rateFan, 'RCXEGG0002');
  check(res.status === 200, 'wrong-code lockout clears after 15 minutes', res.body);
  let sawRate = false;
  for (let i = 0; i < 70; i += 1) {
    const r = await api('POST', '/api/xp/redeem', { token: rateFan, json: { code: 'RCXEGG0002' }, ip: '10.9.9.9' });
    if (r.status === 429) sawRate = true;
  }
  check(sawRate, 'per-IP / per-email limiter returns 429');
}

/* ---------- web page, AASA, CORS, export ---------- */
{
  let res = await api('GET', '/crew/s/belfast-001');
  check(res.status === 200 && res.headers.get('content-type')?.startsWith('text/html') && res.text.includes('recklessraves://crew/s/belfast-001') && res.text.includes('+20 XP') && res.text.includes('COMMON STICKER'), '/crew/s/<id>: landing page deep-links recklessraves://crew/s/<id>, shows tier + XP');
  check(res.text.includes('intent://crew/s/belfast-001#Intent;scheme=recklessraves;package=com.recklessraves.app') && res.text.includes('recklessraves.co.uk/crew?sticker=belfast-001'), '/crew/s/<id>: Android intent link + website claim fallback');
  check(res.text.includes('<link rel="canonical" href="https://go.recklessraves.co.uk/crew/s/belfast-001">'), '/crew/s/<id>: canonical link is go.recklessraves.co.uk');
  check(!/<script/i.test(res.text) && (res.headers.get('content-security-policy') || '').includes("default-src 'none'"), '/crew/s/<id>: no script, strict CSP');
  res = await api('GET', '/crew/s/not-a-sticker');
  check(res.status === 404 && res.text.includes('NOT LIVE YET'), '/crew/s/<unknown> -> 404 page');
  res = await api('GET', '/crew/s/%3Cscript%3E');
  check(res.status === 404 && !res.text.includes('<script>'), '/crew/s/<html> -> 404, escaped');
  res = await api('GET', '/.well-known/apple-app-site-association');
  const aasa = JSON.parse(res.text);
  check(aasa.applinks.details[0].paths.includes('/crew/s/*') && aasa.applinks.details[0].paths.includes('/checkin/*'), 'AASA: /crew/s/* added, /checkin/* kept');
  {
    // Same routes when the request arrives on the go. custom domain (real Host header, not fetch).
    const { request } = await import('node:http');
    const viaGo = (pathname) => new Promise((resolve, reject) => {
      const u = new URL(base);
      const r = request({ host: u.hostname, port: u.port, path: pathname, headers: { Host: 'go.recklessraves.co.uk', 'X-Forwarded-Host': 'go.recklessraves.co.uk', 'X-Forwarded-Proto': 'https' } }, (resp) => {
        let t = '';
        resp.on('data', (c) => (t += c));
        resp.on('end', () => resolve({ status: resp.statusCode, type: resp.headers['content-type'] || '', text: t }));
      });
      r.on('error', reject);
      r.end();
    });
    const goAasa = await viaGo('/.well-known/apple-app-site-association');
    const goPaths = JSON.parse(goAasa.text).applinks.details[0].paths;
    check(goAasa.status === 200 && goAasa.type.startsWith('application/json') && goPaths.includes('/crew/s/*') && goPaths.includes('/checkin/*'), 'Host go.recklessraves.co.uk: AASA 200 JSON with /crew/s/* + /checkin/*');
    const goLinks = await viaGo('/.well-known/assetlinks.json');
    check(goLinks.type.startsWith('application/json') && (goLinks.status === 200 || goLinks.status === 404), 'Host go.recklessraves.co.uk: assetlinks.json served (404 [] until ANDROID_CERT_SHA256 is set)', goLinks.status);
    const goPage = await viaGo('/crew/s/belfast-001');
    check(goPage.status === 200 && goPage.text.includes('COMMON STICKER'), 'Host go.recklessraves.co.uk: /crew/s/<id> landing page');
  }
  const pre = await fetch(`${base}/api/xp/redeem`, { method: 'OPTIONS', headers: { Origin: 'https://www.recklessraves.co.uk', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
  check(pre.status === 204 && pre.headers.get('access-control-allow-origin') === '*' && /authorization/i.test(pre.headers.get('access-control-allow-headers') || ''), 'CORS preflight for recklessraves.co.uk: 204, Authorization allowed');
  res = await api('POST', '/api/xp/redeem', { token: fan, json: { code: 'RCXMOVIE01' }, headers: { Origin: 'https://www.recklessraves.co.uk' } });
  check(res.headers.get('access-control-allow-origin') === '*', 'CORS on the redeem response');
  res = await api('GET', '/api/xp/export');
  check(res.status === 403, 'export without key -> 403');
  res = await api('GET', '/api/xp/export?since=2027-01-01T00:00:00Z', { headers: admin });
  const rows = res.text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  check(rows.length > 0 && rows.every((row) => Date.parse(row.at) >= Date.parse('2027-01-01T00:00:00Z') && row.counted && typeof row.xp === 'number' && row.week && row.year), 'export ?since= filters, rows carry week + year', rows.slice(0, 2));
  const all = readFileSync(path.join(dataDir, 'xp-codes-events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  check(all.every((row) => row.counted === true), 'log holds granted rows only (refusals are not written)');
  // Account delete blanks the email but keeps the claim (re-made account gets USED).
  const delRes = await api('DELETE', '/api/crew', { token: fan });
  const after = readFileSync(path.join(dataDir, 'xp-codes-events.jsonl'), 'utf8');
  check(delRes.status === 200 && !after.includes('fan@example.com') && after.includes('"erased":true'), 'account delete: email removed from the XP code log', delRes.body);
  const again = await signIn('fan@example.com');
  res = await redeem(again, 'RCXMOVIE01');
  check(res.body?.error === 'USED', 're-made account: an already-claimed code is still USED', res.body);
  res = await api('GET', '/api/crew/config');
  check(res.status === 200, 'crew config still served (tickets / merch / ranks untouched)');
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
