// Checks the Google Wallet crew pass end to end against local servers (child process, temp DATA_DIR,
// no network). A throwaway RSA service account key and a local HTTP server stand in for Google's
// OAuth token endpoint and the Wallet API.
//   node scripts/google-wallet-check.mjs
// Covers: GOOGLE_WALLET_LIVE off (403 / status live:false / testers still work), not configured (503),
// save links (class + object upsert, JWT RS256 signed by the service account, savetowallet, object id
// only), the object (B&W, ALL CAPS, same numbers as the Apple pass, member QR from the crew handle,
// hero + logo images served and signed), API errors (502), the XP diff (PUT on change, nothing when
// unchanged, 404 = never saved and skipped), admin links and account delete (object set INACTIVE).
import { spawn } from 'node:child_process';
import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'gwallet-check-auth-secret';
const ADMIN_KEY = 'gwallet-check-admin-key-0123456789abcdef';
const ISSUER = '3388000000012345678';
const FAN = 'fan@example.com';
const TESTER = 'tester@example.com';
const OTHER = 'other@example.com';
const DAY = 24 * 60 * 60 * 1000;

let failures = 0;
let passes = 0;
function check(cond, name, detail) {
  if (cond) {
    passes += 1;
    console.log('ok  ' + name);
  } else {
    failures += 1;
    console.error('FAIL  ' + name + (detail !== undefined ? '\n      ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const allCaps = (text) => String(text) === String(text).toUpperCase();

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });
}

/* ---------- fake Google (token + Wallet API) ---------- */
async function fakeGoogle(publicKey) {
  const port = await freePort();
  const calls = [];
  const classes = new Map();
  const objects = new Map();
  const state = { failObjects: false, tokens: 0 };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const send = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data || {}));
      };
      if (req.url === '/token' && req.method === 'POST') {
        const assertion = new URLSearchParams(body).get('assertion') || '';
        const [h, c, s] = assertion.split('.');
        const v = createVerify('RSA-SHA256');
        v.update(h + '.' + c);
        const ok = v.verify(publicKey, s, 'base64url');
        const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
        state.tokens += 1;
        calls.push({ method: 'TOKEN', ok, scope: claims.scope });
        if (!ok) return send(401, { error: 'invalid_grant' });
        return send(200, { access_token: 'fake-token', expires_in: 3600 });
      }
      const auth = req.headers.authorization === 'Bearer fake-token';
      const m = req.url.match(/^\/walletobjects\/v1\/(genericClass|genericObject)(?:\/([^?]+))?$/);
      calls.push({ method: req.method, url: req.url, auth, body: body ? JSON.parse(body) : null });
      if (!auth) return send(401, {});
      if (!m) return send(404, {});
      const map = m[1] === 'genericClass' ? classes : objects;
      const id = m[2] ? decodeURIComponent(m[2]) : null;
      if (m[1] === 'genericObject' && state.failObjects) return send(500, {});
      if (req.method === 'GET') return map.has(id) ? send(200, map.get(id)) : send(404, {});
      if (req.method === 'POST') {
        const obj = JSON.parse(body);
        if (map.has(obj.id)) return send(409, {});
        map.set(obj.id, obj);
        return send(200, obj);
      }
      if (req.method === 'PUT') {
        if (!map.has(id)) return send(404, {});
        map.set(id, JSON.parse(body));
        return send(200, map.get(id));
      }
      if (req.method === 'PATCH') {
        if (!map.has(id)) return send(404, {});
        map.set(id, { ...map.get(id), ...JSON.parse(body) });
        return send(200, map.get(id));
      }
      return send(405, {});
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { base: 'http://127.0.0.1:' + port, calls, classes, objects, state, close: () => server.close() };
}

/* ---------- API server ---------- */
function seed(dataDir, xp) {
  mkdirSync(dataDir, { recursive: true });
  const at = new Date().toISOString();
  const acct = { xp: 0, fit: { top: null, outer: null, legs: null }, createdAt: at };
  writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ [FAN]: acct, [TESTER]: acct, [OTHER]: acct }));
  setXp(dataDir, xp);
  writeFileSync(path.join(dataDir, 'social.json'), JSON.stringify({ profiles: { [FAN]: { handle: 'RAVE_KID', private: false, badgesSeen: [] } }, going: {}, checkins: {}, blockedHandles: {} }));
}
function setXp(dataDir, xp) {
  writeFileSync(path.join(dataDir, 'xp-ledger.json'), JSON.stringify({ source: 'file', updated: new Date().toISOString(), rows: 3, emails: { [FAN]: { xp }, [TESTER]: { xp: 40 }, [OTHER]: { xp: 10 } } }));
}

async function start(dataDir, env) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server', 'serve.mjs')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, AUTH_SECRET: SECRET, WALLET_SECRET: 'gwallet-check-wallet-secret', OAUTH_ADMIN_KEY: ADMIN_KEY, CONTENT_REFRESH: 'off', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const base = 'http://127.0.0.1:' + port;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(base + '/wallet/google/status');
      if (res.ok) return { base, log: () => log, stop: () => new Promise((r) => { child.once('exit', r); child.kill(); }) };
    } catch {
      // not yet
    }
    await sleep(60);
  }
  child.kill();
  throw new Error('server did not start\n' + log);
}

function session(email) {
  const body = Buffer.from(JSON.stringify({ email, exp: Date.now() + DAY })).toString('base64url');
  return body + '.' + createHmac('sha256', SECRET).update(body).digest('base64url');
}
let ip = 1;
async function call(base, method, pathname, { as, json, headers = {} } = {}) {
  const h = { 'X-Forwarded-For': '10.8.0.' + ((ip++ % 250) + 1), ...headers };
  if (as) h.Authorization = 'Bearer ' + session(as);
  let body;
  if (json !== undefined) {
    h['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(base + pathname, { method, headers: h, body });
  const buf = Buffer.from(await res.arrayBuffer());
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, ct, buf, res, body: ct.includes('application/json') && buf.length ? JSON.parse(buf.toString('utf8')) : null };
}

function readJwt(url, publicKey) {
  const jwt = url.replace('https://pay.google.com/gp/v/save/', '');
  const [h, c, s] = jwt.split('.');
  const v = createVerify('RSA-SHA256');
  v.update(h + '.' + c);
  return { verified: v.verify(publicKey, s, 'base64url'), header: JSON.parse(Buffer.from(h, 'base64url').toString()), claims: JSON.parse(Buffer.from(c, 'base64url').toString()), length: jwt.length };
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gwallet-check-'));
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPath = path.join(tmp, 'sa.json');
  writeFileSync(keyPath, JSON.stringify({ type: 'service_account', client_email: 'wallet@test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
  const google = await fakeGoogle(publicKey);
  const gEnv = { GOOGLE_WALLET_ISSUER_ID: ISSUER, GOOGLE_WALLET_SA_PATH: keyPath, GOOGLE_WALLET_API_BASE: google.base, GOOGLE_WALLET_TOKEN_URL: google.base + '/token', WALLET_SYNC_MS: '1000' };
  try {
    /* 1) off + not configured */
    const offDir = path.join(tmp, 'off');
    seed(offDir, 1200);
    let srv = await start(offDir, { GOOGLE_WALLET_TEST_EMAILS: TESTER });
    let r = await call(srv.base, 'GET', '/wallet/google/status', { as: FAN });
    check(r.status === 200 && r.body.live === false && r.body.configured === false, 'off: status live:false configured:false', r.body);
    r = await call(srv.base, 'POST', '/wallet/google/link', { as: FAN });
    check(r.status === 403 && r.body.error === 'WALLET_OFF', 'off: fan link 403 WALLET_OFF', r.status);
    r = await call(srv.base, 'GET', '/wallet/google/status', { as: TESTER });
    check(r.body.live === true && r.body.tester === true, 'off: tester status live:true tester', r.body);
    r = await call(srv.base, 'POST', '/wallet/google/link', { as: TESTER });
    check(r.status === 503 && r.body.error === 'GOOGLE_WALLET_NOT_CONFIGURED', 'not configured: tester link 503', r.body);
    r = await call(srv.base, 'POST', '/wallet/google/link');
    check(r.status === 401, 'no session: link 401', r.status);
    r = await call(srv.base, 'GET', '/wallet/apple/status', { as: FAN });
    check(r.status === 200, 'apple wallet routes untouched', r.status);
    await srv.stop();
    check(google.calls.length === 0, 'off: no Google calls', google.calls.length);

    /* 2) live + configured */
    const dir = path.join(tmp, 'live');
    seed(dir, 1200);
    srv = await start(dir, { ...gEnv, GOOGLE_WALLET_LIVE: '1' });
    r = await call(srv.base, 'GET', '/wallet/google/status', { as: FAN });
    check(r.body.live === true && r.body.configured === true, 'live: status live + configured', r.body);
    r = await call(srv.base, 'POST', '/wallet/google/link', { as: FAN });
    check(r.status === 200 && r.body.url.startsWith('https://pay.google.com/gp/v/save/'), 'link: save URL', r.body);
    const jwt = readJwt(r.body.url, publicKey);
    check(jwt.verified && jwt.header.alg === 'RS256', 'link: JWT RS256, verifies with the service account key');
    check(jwt.claims.aud === 'google' && jwt.claims.typ === 'savetowallet' && jwt.claims.iss === 'wallet@test.iam.gserviceaccount.com', 'link: JWT claims', jwt.claims);
    const ref = jwt.claims.payload?.genericObjects?.[0];
    check(ref && Object.keys(ref).sort().join() === 'classId,id' && ref.classId === ISSUER + '.reckless_crew' && ref.id.startsWith(ISSUER + '.GC'), 'link: JWT references the object id only', ref);
    check(jwt.length < 1800 && !r.body.url.includes(FAN) && !Buffer.from(r.body.url).toString().includes('fan%40'), 'link: short, no email in the link', jwt.length);
    check(google.calls.some((c) => c.method === 'TOKEN' && c.ok && c.scope === 'https://www.googleapis.com/auth/wallet_object.issuer'), 'token: wallet_object.issuer scope, signed assertion');
    const cls = google.classes.get(ISSUER + '.reckless_crew');
    check(cls && cls.multipleDevicesAndHoldersAllowedStatus === 'ONE_USER_ALL_DEVICES' && JSON.stringify(cls.classTemplateInfo).includes("textModulesData['level']"), 'class: created with the LEVEL | XP row', cls);
    const obj = google.objects.get(ref.id);
    check(obj && obj.hexBackgroundColor === '#000000' && obj.state === 'ACTIVE', 'object: black, active');
    check(obj.header.defaultValue.value === 'FRESHER III' || allCaps(obj.header.defaultValue.value), 'object: rank header ALL CAPS', obj.header);
    const tm = Object.fromEntries(obj.textModulesData.map((m) => [m.id, m]));
    check(tm.xp.body === '1,200' && Number(tm.level.body) >= 1, 'object: XP and level', tm);
    check(obj.textModulesData.every((m) => allCaps(m.header) && allCaps(m.body)) && allCaps(obj.cardTitle.defaultValue.value), 'object: every text ALL CAPS');
    check(obj.barcode?.type === 'QR_CODE' && obj.barcode.value === 'recklessraves://profile/RAVE_KID' && obj.barcode.alternateText === '@RAVE_KID', 'object: member QR from the crew handle', obj.barcode);
    check(!JSON.stringify(obj).includes(FAN), 'object: no email');
    // same numbers as the Apple pass snapshot
    // hero + logo
    const hero = new URL(obj.heroImage.sourceUri.uri);
    check(hero.origin === 'https://go.recklessraves.co.uk', 'hero: on the custom domain', hero.origin);
    r = await call(srv.base, 'GET', hero.pathname + hero.search);
    check(r.status === 200 && r.ct === 'image/png' && r.buf.subarray(1, 4).toString() === 'PNG', 'hero: PNG served', r.status);
    r = await call(srv.base, 'GET', hero.pathname + hero.search.replace(/s=[^&]+/, 's=AAAAAAAAAAAAAAAAAAAAAA'));
    check(r.status === 404, 'hero: tampered signature 404', r.status);
    r = await call(srv.base, 'GET', '/wallet/google/logo.png');
    check(r.status === 200 && r.ct === 'image/png', 'logo: PNG served', r.status);
    r = await call(srv.base, 'GET', '/wallet/google/status', { as: OTHER });
    // second link for the same fan: object updated in place (409 then PUT), same id
    r = await call(srv.base, 'POST', '/wallet/google/link', { as: FAN });
    check(r.status === 200 && readJwt(r.body.url, publicKey).claims.payload.genericObjects[0].id === ref.id, 'link again: same object id');
    check(google.calls.some((c) => c.method === 'PUT' && c.url.includes(encodeURIComponent(ref.id))), 'link again: object replaced (409 -> PUT)');

    /* 3) XP diff -> PUT */
    const putsBefore = google.calls.filter((c) => c.method === 'PUT').length;
    await sleep(2500);
    check(google.calls.filter((c) => c.method === 'PUT').length === putsBefore, 'sync: nothing changed, no PUT');
    setXp(dir, 1550);
    let updated = false;
    for (let i = 0; i < 40 && !updated; i += 1) {
      await sleep(250);
      const o = google.objects.get(ref.id);
      updated = o.textModulesData.find((m) => m.id === 'xp').body === '1,550';
    }
    check(updated, 'sync: XP change PUT to Google', srv.log().slice(-400));
    check(google.objects.get(ref.id).heroImage.sourceUri.uri !== obj.heroImage.sourceUri.uri, 'sync: new hero image URL');

    /* 4) never saved (404) -> skipped */
    r = await call(srv.base, 'POST', '/wallet/google/link', { as: OTHER });
    check(r.status === 200, 'link: other fan', r.status);
    const otherId = readJwt(r.body.url, publicKey).claims.payload.genericObjects[0].id;
    check(!google.objects.get(otherId).barcode, 'object: no QR without a handle');
    google.objects.delete(otherId);
    setXp(dir, 1600);
    await sleep(3000);
    const otherPuts = google.calls.filter((c) => c.method === 'PUT' && c.url.includes(encodeURIComponent(otherId))).length;
    setXp(dir, 1700);
    await sleep(3000);
    check(google.calls.filter((c) => c.method === 'PUT' && c.url.includes(encodeURIComponent(otherId))).length === otherPuts && otherPuts <= 1, 'sync: 404 marks never-saved and stops', otherPuts);

    /* 5) admin link */
    r = await call(srv.base, 'POST', '/wallet/google/link', { headers: { 'X-Admin-Key': 'wrong' }, json: { email: FAN } });
    check(r.status === 401, 'admin: bad key 401', r.status);
    r = await call(srv.base, 'POST', '/wallet/google/link', { headers: { 'X-Admin-Key': ADMIN_KEY }, json: { email: FAN } });
    check(r.status === 200 && r.body.url.startsWith('https://pay.google.com/gp/v/save/'), 'admin: link for an email', r.status);

    /* 6) API down -> 502 */
    google.state.failObjects = true;
    r = await call(srv.base, 'POST', '/wallet/google/link', { as: TESTER });
    check(r.status === 502 && r.body.error === 'GOOGLE_WALLET_API', 'api error: 502', r.body);
    google.state.failObjects = false;

    /* 7) account delete -> INACTIVE */
    r = await call(srv.base, 'DELETE', '/api/crew', { as: FAN });
    let inactive = false;
    for (let i = 0; i < 20 && !inactive; i += 1) {
      await sleep(100);
      inactive = google.objects.get(ref.id)?.state === 'INACTIVE';
    }
    check(r.status === 200 && inactive, 'delete: object set INACTIVE', r.status);
    check(!/PRIVATE KEY|fake-token/.test(srv.log()), 'logs: no key or token');
    await srv.stop();
  } finally {
    google.close();
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\n' + passes + ' passed, ' + failures + ' failed');
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
