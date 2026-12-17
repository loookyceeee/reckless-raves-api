// Checks top-3 25% merch codes on GET /api/reps/me and the admin route
// GET/POST /api/reps/admin/rewards against a local server.
//   node scripts/rep-rewards-check.mjs
// Temp DATA_DIR, no network. Does not print the admin key.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'local-rep-rewards-secret';
const ADMIN_KEY = 'local-rep-rewards-admin-key-0123456789';
const dataDir = mkdtempSync(path.join(tmpdir(), 'rr-rep-rewards-'));
let failures = 0;
let passes = 0;
function check(cond, label) {
  if (cond) { passes += 1; console.log(`ok   ${label}`); } else { failures += 1; console.log(`FAIL ${label}`); }
}

mkdirSync(dataDir, { recursive: true });
const { writeFileSync } = await import('node:fs');
writeFileSync(path.join(dataDir, 'content.json'), JSON.stringify({
  updatedAt: '2026-12-07T12:00:00.000Z', records: [], products: [],
  events: [
    { id: 'temple-009', skiddleId: '42853722', title: 'THE TEMPLE 009', startDate: '2026-12-26T15:00:00.000Z' },
    { id: 'e43187226', skiddleId: '43187226', title: 'LOCATION X NYE', startDate: '2026-12-31T21:00:00.000Z' },
  ],
}));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}
async function start() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server', 'serve.mjs')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, AUTH_SECRET: SECRET, OAUTH_ADMIN_KEY: ADMIN_KEY, CONTENT_REFRESH: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try { const res = await fetch(`${base}/api/health`); if (res.ok) return { base, child }; } catch { /* not yet */ }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  child.kill();
  throw new Error('server did not start');
}
async function api(base, method, pathname, { json, headers } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: { ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...(headers || {}) },
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body, text };
}
const admin = { 'X-Admin-Key': ADMIN_KEY };
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const top3 = (ev) => (ev?.rewardsEarned || []).find((r) => r && r.id === 'top3-merch') || null;
const evOf = (me, id) => me.body?.events?.find((e) => e.eventId === id) || null;

const seed = JSON.parse(readFileSync(path.join(root, 'server', 'rep-rewards.json'), 'utf8'));
const codeFor = (eventId, place) => seed.codes.find((c) => c.eventId === eventId && c.place === place).code;

let server;
try {
  server = await start();
  const { base } = server;
  check(seed.codes.length === 12 && seed.codes.every((c) => c.squarespaceStatus === 'pending_load' && c.status === 'reserved'), 'bundled seed has the 12 codes, all pending_load / reserved');

  // Snapshot like live on 17 Dec: Temple 008 + afterparty have dropped off.
  const snap = await api(base, 'POST', '/api/reps', { headers: admin, json: {
    updatedAt: '2026-12-07T09:31:18.301Z', source: 'check',
    events: [
      { eventId: 'temple-009', skiddleId: '42853722', reps: [
        { name: 'Ann One', tickets: 3, points: 900, repId: '880001' },
        { name: 'Bob Two', tickets: 2, points: 600, repId: '880002' },
        { name: 'Cat Three', tickets: 1, points: 300, repId: '880003' },
        { name: 'Dan Four', tickets: 1, points: 100, repId: '880004' },
      ] },
    ],
  } });
  check(snap.status === 200, 'snapshot stored');

  const signIn = async (email) => (await api(base, 'POST', '/api/auth/request', { json: { email } })).body.token;
  const ann = await signIn('ann.rr@example.com');
  const bob = await signIn('bob.rr@example.com');
  const zoe = await signIn('zoe.rr@example.com'); // Temple 008 winner, event no longer on the feed
  for (const [tok, id] of [[ann, '880001'], [bob, '880002'], [zoe, '880009']]) {
    const r = await api(base, 'POST', '/api/reps/link', { headers: bearer(tok), json: { repId: id } });
    if (id !== '880009') check(r.status === 200, `link ${id}`);
    else check(r.status === 404, 'a past-event rep cannot link while no final standings are recorded');
  }

  const noKey = await api(base, 'GET', '/api/reps/admin/rewards');
  check(noKey.status === 403, 'admin rewards GET needs the admin key');
  const noKeyPost = await api(base, 'POST', '/api/reps/admin/rewards', { json: { codes: [] } });
  check(noKeyPost.status === 403, 'admin rewards POST needs the admin key');
  const list = await api(base, 'GET', '/api/reps/admin/rewards', { headers: admin });
  check(list.status === 200 && list.body.codes.length === 12 && list.body.codes.every((c) => c.served === false), 'admin list shows 12 codes, none served');
  check(!existsSync(path.join(dataDir, 'rep-rewards.json')), 'reading does not write the rewards file');

  let me = await api(base, 'GET', '/api/reps/me', { headers: bearer(ann) });
  let t = top3(evOf(me, 'temple-009'));
  check(t && t.place === 1 && t.code === null && evOf(me, 'temple-009').merchCode === null, 'top 3 reward is an object with code null before finals and load');
  check(t && typeof t.label === 'string' && !me.text.includes('"name"'), 'reward objects carry label, and me still has no "name"');
  const tiers = (evOf(me, 'temple-009').rewardsEarned || []).filter((r) => r.id !== 'top3-merch');
  check(tiers.length === 1 && tiers[0].id === 'half-off' && tiers[0].label === '50% OFF', 'tier rewards are objects the app can read');

  // Finals recorded, codes still pending: still no code.
  const fin = await api(base, 'POST', '/api/reps/admin/rewards', { headers: admin, json: { finals: {
    'temple-009': { places: [ { place: 1, repId: '880001', displayName: 'ANN O', tickets: 3, points: 900 }, { place: 2, repId: '880002', displayName: 'BOB T', tickets: 2, points: 600 } ] },
    'temple-008': { places: [ { place: 1, repId: '880009', displayName: 'ZOE Z', tickets: 12, points: 4390 } ] },
  } } });
  check(fin.status === 200 && fin.body.finals['temple-008']?.places?.length === 1, 'admin records final standings');
  me = await api(base, 'GET', '/api/reps/me', { headers: bearer(ann) });
  check(top3(evOf(me, 'temple-009'))?.code === null, 'finals alone do not reveal a code while pending_load');

  const zoeLink = await api(base, 'POST', '/api/reps/link', { headers: bearer(zoe), json: { repId: '880009' } });
  check(zoeLink.status === 200, 'a past-event finalist can link once finals are recorded');
  me = await api(base, 'GET', '/api/reps/me', { headers: bearer(zoe) });
  check(evOf(me, 'temple-008') && top3(evOf(me, 'temple-008'))?.place === 1 && top3(evOf(me, 'temple-008'))?.code === null, 'past event shows from finals with code null while pending');

  // Loaded but not issued: still no code.
  await api(base, 'POST', '/api/reps/admin/rewards', { headers: admin, json: { codes: [{ code: codeFor('temple-009', 1).toLowerCase(), squarespaceStatus: 'loaded' }] } });
  me = await api(base, 'GET', '/api/reps/me', { headers: bearer(ann) });
  check(top3(evOf(me, 'temple-009'))?.code === null, 'loaded without issued still returns no code');

  // Loaded + issued: code served to the final place holder only.
  const up = await api(base, 'POST', '/api/reps/admin/rewards', { headers: admin, json: { codes: [
    { code: codeFor('temple-009', 1), status: 'issued' },
    { code: codeFor('temple-009', 2), squarespaceStatus: 'loaded', status: 'issued' },
    { code: codeFor('temple-008', 1), squarespaceStatus: 'loaded', status: 'issued' },
  ] } });
  check(up.status === 200, 'admin marks codes loaded and issued');
  me = await api(base, 'GET', '/api/reps/me', { headers: bearer(ann) });
  check(top3(evOf(me, 'temple-009'))?.code === codeFor('temple-009', 1) && evOf(me, 'temple-009').merchCode === codeFor('temple-009', 1), 'place 1 gets the place 1 code once loaded and issued');
  me = await api(base, 'GET', '/api/reps/me', { headers: bearer(bob) });
  check(top3(evOf(me, 'temple-009'))?.code === codeFor('temple-009', 2), 'place 2 gets the place 2 code');
  me = await api(base, 'GET', '/api/reps/me', { headers: bearer(zoe) });
  check(top3(evOf(me, 'temple-008'))?.code === codeFor('temple-008', 1), 'past-event finalist gets the code');
  const pub = await api(base, 'GET', '/api/reps');
  check(!seed.codes.some((c) => pub.text.includes(c.code)), 'public GET /api/reps never includes a code');

  // Current rank 3 but not in finals: no top-3 reward once finals are locked.
  const cat = await signIn('cat.rr@example.com');
  await api(base, 'POST', '/api/reps/link', { headers: bearer(cat), json: { repId: '880003' } });
  me = await api(base, 'GET', '/api/reps/me', { headers: bearer(cat) });
  check(top3(evOf(me, 'temple-009')) === null && evOf(me, 'temple-009').merchCode === null, 'a rep outside the recorded finals gets no top-3 reward');

  // Bad input rejected, nothing changed.
  const bad = await api(base, 'POST', '/api/reps/admin/rewards', { headers: admin, json: { codes: [{ code: 'REP25ZZZZZZZZ', status: 'issued' }] } });
  check(bad.status === 400, 'unknown code is rejected');
  const badFin = await api(base, 'POST', '/api/reps/admin/rewards', { headers: admin, json: { finals: { 'e43187226': { places: [{ place: 1, repId: '1' }, { place: 1, repId: '2' }] } } } });
  check(badFin.status === 400, 'duplicate final places are rejected');

  // Disable: code withdrawn.
  await api(base, 'POST', '/api/reps/admin/rewards', { headers: admin, json: { codes: [{ code: codeFor('temple-009', 2), squarespaceStatus: 'disabled' }] } });
  me = await api(base, 'GET', '/api/reps/me', { headers: bearer(bob) });
  check(top3(evOf(me, 'temple-009'))?.code === null, 'a disabled code is no longer served');

  // Expired: code withdrawn.
  await api(base, 'POST', '/api/reps/admin/rewards', { headers: admin, json: { codes: [{ code: codeFor('temple-009', 1), expiresAt: '2026-01-01' }] } });
  me = await api(base, 'GET', '/api/reps/me', { headers: bearer(ann) });
  check(top3(evOf(me, 'temple-009'))?.code === null, 'an expired code is no longer served');

  // Restart keeps the rewards file.
  server.child.kill();
  server = await start();
  me = await api(server.base, 'GET', '/api/reps/me', { headers: bearer(zoe) });
  check(top3(evOf(me, 'temple-008'))?.code === codeFor('temple-008', 1), 'loaded codes and finals survive a restart');
} catch (error) {
  failures += 1;
  console.log(`FAIL ${error instanceof Error ? error.stack : error}`);
} finally {
  server?.child?.kill();
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
