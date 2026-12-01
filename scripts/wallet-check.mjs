// Checks the Apple Wallet crew pass end to end against local servers (child processes, temp DATA_DIR,
// no network). A throwaway self-signed "WWDR" CA and pass certificate stand in for Apple's, and a local
// HTTP/2 TLS server stands in for APNs.
//   node scripts/wallet-check.mjs
// Covers: WALLET_LIVE off (403 / status live:false / testers still work), not configured (503),
// GET /wallet/apple/pass (pass.json fields, B&W, ALL CAPS, member QR from the crew handle, manifest hashes,
// PKCS#7 signature verifies against the test CA), add links (mint, use, tamper, expiry, admin TTL),
// the PassKit web service (register/unregister, serials since tag, latest pass + 304, log, auth),
// the XP diff + APNs pass-update push (topic = pass type id, client cert = pass cert, no push when
// nothing changed, 410 drops the device) and account delete.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createSecureServer } from 'node:http2';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'wallet-check-auth-secret';
const WALLET_SECRET = 'wallet-check-wallet-secret';
const ADMIN_KEY = 'wallet-check-admin-key-0123456789abcdef';
const PASS_TYPE = 'pass.com.recklessraves.crew';
const FAN = 'fan@example.com';
const TESTER = 'tester@example.com';
const DAY = 24 * 60 * 60 * 1000;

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/* ---------- throwaway certificates (openssl) ---------- */
function makeCerts(dir) {
  const run = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'wwdr.pem', '-days', '2', '-subj', '/CN=TEST WWDR CA/O=Wallet Check');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'pass.key', '-out', 'pass.csr', '-subj', `/UID=${PASS_TYPE}/CN=Pass Type ID: ${PASS_TYPE}/OU=XY99374YG6/O=Wallet Check`);
  run('x509', '-req', '-in', 'pass.csr', '-CA', 'wwdr.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'pass.pem', '-days', '2');
  // TLS cert for the fake APNs host.
  writeFileSync(path.join(dir, 'san.cnf'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\n');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'apns.key', '-out', 'apns.csr', '-subj', '/CN=localhost');
  run('x509', '-req', '-in', 'apns.csr', '-CA', 'wwdr.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'apns.pem', '-days', '2', '-extfile', 'san.cnf');
  return {
    cert: path.join(dir, 'pass.pem'),
    key: path.join(dir, 'pass.key'),
    wwdr: path.join(dir, 'wwdr.pem'),
    apnsCert: path.join(dir, 'apns.pem'),
    apnsKey: path.join(dir, 'apns.key'),
  };
}

/* ---------- fake APNs ---------- */
async function fakeApns(certs) {
  const port = await freePort();
  const hits = [];
  const goneTokens = new Set();
  const server = createSecureServer({ key: readFileSync(certs.apnsKey), cert: readFileSync(certs.apnsCert), requestCert: true, rejectUnauthorized: false });
  server.on('stream', (stream, headers) => {
    let body = '';
    stream.on('data', (d) => (body += d));
    stream.on('end', () => {
      const peer = stream.session.socket.getPeerCertificate();
      const token = String(headers[':path']).replace('/3/device/', '');
      hits.push({ path: headers[':path'], topic: headers['apns-topic'], body, peerCn: peer?.subject?.CN || null, token });
      stream.respond({ ':status': goneTokens.has(token) ? 410 : 200 });
      stream.end(goneTokens.has(token) ? JSON.stringify({ reason: 'Unregistered' }) : '');
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { host: `127.0.0.1:${port}`, hits, goneTokens, close: () => server.close() };
}

/* ---------- API server ---------- */
function seed(dataDir, xp) {
  mkdirSync(dataDir, { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ [FAN]: { xp: 0, fit: { top: null, outer: null, legs: null }, createdAt: at }, [TESTER]: { xp: 0, fit: { top: null, outer: null, legs: null }, createdAt: at } }));
  setXp(dataDir, xp);
  writeFileSync(path.join(dataDir, 'social.json'), JSON.stringify({ profiles: { [FAN]: { handle: 'RAVE_KID', private: false, badgesSeen: [] } }, going: {}, checkins: {}, blockedHandles: {} }));
}
function setXp(dataDir, xp) {
  writeFileSync(path.join(dataDir, 'xp-ledger.json'), JSON.stringify({ source: 'file', updated: new Date().toISOString(), rows: 2, emails: { [FAN]: { xp }, [TESTER]: { xp: 40 } } }));
}

async function start(dataDir, env) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server', 'serve.mjs')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, AUTH_SECRET: SECRET, WALLET_SECRET, OAUTH_ADMIN_KEY: ADMIN_KEY, CONTENT_REFRESH: 'off', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/wallet/apple/status`);
      if (res.ok) return { base, log: () => log, stop: () => new Promise((r) => { child.once('exit', r); child.kill(); }) };
    } catch {
      // not yet
    }
    await sleep(60);
  }
  child.kill();
  throw new Error(`server did not start\n${log}`);
}

function session(email) {
  const body = Buffer.from(JSON.stringify({ email, exp: Date.now() + DAY })).toString('base64url');
  return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
}
let ip = 1;
async function call(base, method, pathname, { as, json, headers = {} } = {}) {
  const h = { 'X-Forwarded-For': `10.9.0.${(ip++ % 250) + 1}`, ...headers };
  if (as) h.Authorization = `Bearer ${session(as)}`;
  let body;
  if (json !== undefined) {
    h['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(`${base}${pathname}`, { method, headers: h, body });
  const buf = Buffer.from(await res.arrayBuffer());
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, ct, buf, res, body: ct.includes('application/json') && buf.length ? JSON.parse(buf.toString('utf8')) : null, text: buf.toString('utf8') };
}

/** Unzips a .pkpass into a temp dir and returns { dir, pass, manifest }. */
function openPass(buf, tmp, name) {
  const dir = path.join(tmp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'pass.pkpass'), buf);
  execFileSync('unzip', ['-o', '-q', 'pass.pkpass', '-d', 'x'], { cwd: dir });
  const x = path.join(dir, 'x');
  return { dir: x, pass: JSON.parse(readFileSync(path.join(x, 'pass.json'), 'utf8')), manifest: JSON.parse(readFileSync(path.join(x, 'manifest.json'), 'utf8')) };
}

const allCaps = (text) => String(text) === String(text).toUpperCase();

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'wallet-check-'));
  const certs = makeCerts(tmp);
  const apns = await fakeApns(certs);
  const certEnv = { PASS_TYPE_ID: PASS_TYPE, PASS_CERT_PATH: certs.cert, PASS_KEY_PATH: certs.key, PASS_WWDR_PATH: certs.wwdr, WALLET_APNS_HOST: apns.host, WALLET_APNS_CA_PATH: certs.wwdr, WALLET_SYNC_MS: '1000' };
  try {
    /* 1) off */
    const offDir = path.join(tmp, 'off');
    seed(offDir, 1200);
    let srv = await start(offDir, { ...certEnv, WALLET_TEST_EMAILS: TESTER });
    let r = await call(srv.base, 'GET', '/wallet/apple/status', { as: FAN });
    check(r.status === 200 && r.body.live === false && r.body.configured === true, 'off: status live:false', r.body);
    r = await call(srv.base, 'GET', '/wallet/apple/pass', { as: FAN });
    check(r.status === 403 && r.body.error === 'WALLET_OFF', 'off: pass 403 WALLET_OFF', r.status);
    r = await call(srv.base, 'POST', '/wallet/apple/link', { as: FAN });
    check(r.status === 403, 'off: link 403', r.status);
    r = await call(srv.base, 'GET', '/wallet/apple/status', { as: TESTER });
    check(r.body.live === true && r.body.tester === true, 'off: tester sees live:true', r.body);
    r = await call(srv.base, 'GET', '/wallet/apple/pass', { as: TESTER });
    check(r.status === 200 && r.ct === 'application/vnd.apple.pkpass', 'off: tester gets a pass', r.status);
    const testerPass = openPass(r.buf, tmp, 'tester');
    check(!testerPass.pass.barcodes, 'tester without a handle: no QR, back says set a handle');
    check(!testerPass.pass.storeCard.auxiliaryFields || testerPass.pass.storeCard.auxiliaryFields.length === 0, 'tester: no handle or discount fields on the front', testerPass.pass.storeCard.auxiliaryFields);
    check(!testerPass.pass.storeCard.secondaryFields.some((f) => f.key === 'next'), 'tester: no to-level field on the front');
    check(!testerPass.pass.storeCard.backFields.some((f) => /AT \d/.test(f.value) || /UNLOCKS/.test(f.value)), 'tester: no future discount copy on the back');
    check(testerPass.pass.webServiceURL === 'https://go.recklessraves.co.uk/wallet/apple', 'default webServiceURL: https://go.recklessraves.co.uk/wallet/apple', testerPass.pass.webServiceURL);
    r = await call(srv.base, 'POST', '/wallet/apple/link', { as: TESTER });
    check(r.status === 200 && r.body.url.startsWith('https://go.recklessraves.co.uk/wallet/apple/add?t=w1.'), 'default add link host: go.recklessraves.co.uk', r.body?.url?.split('?')[0]);
    await srv.stop();

    /* 2) live, not configured */
    const ncDir = path.join(tmp, 'nc');
    seed(ncDir, 1200);
    srv = await start(ncDir, { WALLET_LIVE: '1' });
    r = await call(srv.base, 'GET', '/wallet/apple/pass', { as: FAN });
    check(r.status === 503 && r.body.error === 'WALLET_NOT_CONFIGURED', 'no certs: 503 WALLET_NOT_CONFIGURED', r.status);
    r = await call(srv.base, 'GET', '/wallet/apple/status');
    check(r.body.configured === false, 'no certs: status configured:false');
    await srv.stop();

    /* 3) live */
    const dir = path.join(tmp, 'live');
    seed(dir, 1200);
    srv = await start(dir, { ...certEnv, WALLET_LIVE: '1', WALLET_WEB_SERVICE_BASE: 'https://api.example.test' });
    r = await call(srv.base, 'GET', '/wallet/apple/pass');
    check(r.status === 401, 'pass without session: 401');
    r = await call(srv.base, 'GET', '/wallet/apple/pass', { as: 'nobody@example.com' });
    check(r.status === 401, 'pass for an email with no account: 401');
    r = await call(srv.base, 'GET', '/wallet/apple/pass', { as: FAN });
    check(r.status === 200 && r.ct === 'application/vnd.apple.pkpass', 'pass: 200 application/vnd.apple.pkpass', r.status);
    check(/attachment; filename="reckless-crew.pkpass"/.test(r.res.headers.get('content-disposition') || ''), 'pass: attachment filename');
    check(r.res.headers.get('access-control-allow-origin') === '*', 'pass: CORS *');
    const first = openPass(r.buf, tmp, 'first');
    const pj = first.pass;
    check(pj.passTypeIdentifier === PASS_TYPE && pj.teamIdentifier === 'XY99374YG6', 'pass.json: pass type id + team XY99374YG6', [pj.passTypeIdentifier, pj.teamIdentifier]);
    check(pj.storeCard && !pj.generic, 'pass.json: storeCard');
    check(pj.backgroundColor === 'rgb(0, 0, 0)' && pj.foregroundColor === 'rgb(255, 255, 255)' && pj.labelColor === 'rgb(160, 160, 160)', 'pass.json: black, white values, muted labels');
    check(pj.webServiceURL === 'https://api.example.test/wallet/apple' && typeof pj.authenticationToken === 'string' && pj.authenticationToken.length >= 16, 'pass.json: webServiceURL + auth token');
    check(/^RC[A-Za-z0-9_-]{22}$/.test(pj.serialNumber) && !pj.serialNumber.includes('fan'), 'pass.json: opaque serial', pj.serialNumber);
    check(!JSON.stringify(pj).includes(FAN), 'pass.json: no email anywhere');
    check(pj.storeCard.headerFields[0].label === 'LEVEL' && pj.storeCard.headerFields[0].value === '4', 'front: LEVEL 4 at 1,200 XP', pj.storeCard.headerFields);
    check(!pj.storeCard.primaryFields || pj.storeCard.primaryFields.length === 0, 'front: no primary field (rank is on the strip)', pj.storeCard.primaryFields);
    check(pj.storeCard.backFields[0].value === 'CASUAL RAVER I' && pj.storeCard.backFields[0].label === 'CREW RANK', 'back: crew rank CASUAL RAVER I', pj.storeCard.backFields[0]);
    check(pj.storeCard.secondaryFields.length === 1 && pj.storeCard.secondaryFields[0].label === 'XP' && pj.storeCard.secondaryFields[0].value === '1,200', 'front: only XP below the bar', pj.storeCard.secondaryFields);
    check(!pj.storeCard.auxiliaryFields || pj.storeCard.auxiliaryFields.length === 0, 'front: no handle, to-level or discount fields', pj.storeCard.auxiliaryFields);
    check(pj.storeCard.backFields.some((f) => f.key === 'discount' && f.value === '5% OFF'), 'back: active 5% crew discount only', pj.storeCard.backFields);
    const texts = ['storeCard'].flatMap((t) => ['headerFields', 'primaryFields', 'secondaryFields', 'auxiliaryFields', 'backFields'].flatMap((f) => pj[t][f] || [])).flatMap((f) => [f.label, f.value]).concat([pj.organizationName, pj.description, pj.logoText]);
    check(texts.every((t) => t === undefined || allCaps(t) || /^https:\/\//.test(t)), 'pass text: ALL CAPS', texts.filter((t) => t && !allCaps(t)));
    check(pj.barcodes?.[0]?.format === 'PKBarcodeFormatQR' && pj.barcodes[0].message === 'recklessraves://profile/RAVE_KID' && pj.barcodes[0].altText === '@RAVE_KID', 'member QR = crew handle profile link', pj.barcodes);
    for (const name of ['icon.png', 'icon@2x.png', 'logo.png', 'logo@2x.png', 'strip.png', 'strip@2x.png', 'strip@3x.png']) {
      const file = readFileSync(path.join(first.dir, name));
      check(first.manifest[name] === createHash('sha1').update(file).digest('hex'), `manifest: ${name} hash`);
    }
    check(first.manifest['pass.json'] === createHash('sha1').update(readFileSync(path.join(first.dir, 'pass.json'))).digest('hex'), 'manifest: pass.json hash');
    let verified = false;
    try {
      execFileSync('openssl', ['smime', '-verify', '-binary', '-inform', 'DER', '-in', 'signature', '-content', 'manifest.json', '-CAfile', certs.wwdr, '-purpose', 'any', '-out', '/dev/null'], { cwd: first.dir, stdio: ['ignore', 'pipe', 'pipe'] });
      verified = true;
    } catch (error) {
      verified = String(error.stderr || error);
    }
    check(verified === true, 'signature: detached PKCS#7 over manifest.json verifies against the WWDR test CA', verified);
    const signers = execFileSync('openssl', ['pkcs7', '-inform', 'DER', '-in', 'signature', '-print_certs', '-noout'], { cwd: first.dir }).toString();
    check(signers.includes(`Pass Type ID: ${PASS_TYPE}`) && signers.includes('TEST WWDR CA'), 'signature: carries the pass cert and the WWDR cert');
    const serial = pj.serialNumber;
    const auth = { Authorization: `ApplePass ${pj.authenticationToken}` };

    /* add links */
    r = await call(srv.base, 'POST', '/wallet/apple/link', { as: FAN });
    check(r.status === 200 && /\/wallet\/apple\/add\?t=w1\./.test(r.body.url), 'link: minted', r.body);
    const ttl = Date.parse(r.body.expiresAt) - Date.now();
    check(ttl > 14 * 60 * 1000 && ttl <= 15 * 60 * 1000 + 1000, 'link: 15 minute expiry', ttl);
    check(!r.body.url.includes('fan') && !r.text.includes(FAN), 'link: no email in url or body');
    const linkPath = new URL(r.body.url).pathname + new URL(r.body.url).search;
    r = await call(srv.base, 'GET', linkPath);
    check(r.status === 200 && r.ct === 'application/vnd.apple.pkpass', 'link: opens the pass with no header', r.status);
    check(openPass(r.buf, tmp, 'link').pass.serialNumber === serial, 'link: same serial as the app pass');
    const tampered = linkPath.slice(0, -2) + (linkPath.endsWith('AA') ? 'BB' : 'AA');
    r = await call(srv.base, 'GET', tampered);
    check(r.status === 404 && r.text.includes('LINK NOT VALID'), 'link: tampered token 404 page', r.status);
    const t = new URL(`http://x${linkPath}`).searchParams.get('t').split('.');
    const expBody = `w1.${t[1]}.${Math.floor((Date.now() - 60000) / 1000).toString(36)}`;
    const expired = `${expBody}.${createHmac('sha256', WALLET_SECRET).update(`wallet-add:${expBody}`).digest('base64url').slice(0, 32)}`;
    r = await call(srv.base, 'GET', `/wallet/apple/add?t=${expired}`);
    check(r.status === 410 && r.text.includes('LINK EXPIRED'), 'link: expired token 410 page', r.status);
    r = await call(srv.base, 'POST', '/wallet/apple/link', { headers: { 'X-Admin-Key': ADMIN_KEY }, json: { email: FAN, ttlHours: 500 } });
    check(r.status === 200 && Date.parse(r.body.expiresAt) - Date.now() <= 72 * 3600 * 1000 + 1000 && Date.parse(r.body.expiresAt) - Date.now() > 71 * 3600 * 1000, 'admin link: TTL capped at 72 h', r.body);
    r = await call(srv.base, 'POST', '/wallet/apple/link', { headers: { 'X-Admin-Key': 'wrong-key-wrong-key-wrong-key' }, json: { email: FAN } });
    check(r.status === 401, 'admin link: wrong key 401');
    r = await call(srv.base, 'OPTIONS', '/wallet/apple/link', { headers: { Origin: 'https://www.recklessraves.co.uk' } });
    check(r.status === 204 && r.res.headers.get('access-control-allow-origin') === '*' && /Authorization/.test(r.res.headers.get('access-control-allow-headers') || ''), 'link: CORS preflight 204');

    /* web service */
    const dev1 = 'device-one';
    const dev2 = 'device-two';
    const regPath = (dev) => `/wallet/apple/v1/devices/${dev}/registrations/${PASS_TYPE}/${serial}`;
    r = await call(srv.base, 'POST', regPath(dev1), { headers: { Authorization: 'ApplePass nope' }, json: { pushToken: 'aaaa1111bbbb2222' } });
    check(r.status === 401, 'register: wrong auth 401');
    r = await call(srv.base, 'POST', regPath(dev1), { headers: auth, json: { pushToken: 'aaaa1111bbbb2222' } });
    check(r.status === 201, 'register: 201 new', r.status);
    r = await call(srv.base, 'POST', regPath(dev1), { headers: auth, json: { pushToken: 'aaaa1111bbbb2222' } });
    check(r.status === 200, 'register: 200 again', r.status);
    r = await call(srv.base, 'POST', regPath(dev2), { headers: auth, json: { pushToken: 'dead0000dead0000' } });
    check(r.status === 201, 'register: second device 201');
    r = await call(srv.base, 'GET', `/wallet/apple/v1/devices/${dev1}/registrations/${PASS_TYPE}`);
    check(r.status === 200 && r.body.serialNumbers?.[0] === serial && /^\d+$/.test(r.body.lastUpdated), 'serials: 200 with lastUpdated', r.body);
    const tag1 = r.body.lastUpdated;
    r = await call(srv.base, 'GET', `/wallet/apple/v1/devices/${dev1}/registrations/${PASS_TYPE}?passesUpdatedSince=${tag1}`);
    check(r.status === 204, 'serials since tag: 204 nothing new', r.status);
    r = await call(srv.base, 'GET', `/wallet/apple/v1/devices/unknown/registrations/${PASS_TYPE}`);
    check(r.status === 204, 'serials: unknown device 204');
    r = await call(srv.base, 'GET', `/wallet/apple/v1/passes/${PASS_TYPE}/${serial}`, { headers: auth });
    check(r.status === 200 && r.ct === 'application/vnd.apple.pkpass' && r.res.headers.get('last-modified'), 'latest pass: 200 + Last-Modified', r.status);
    const lastModified = r.res.headers.get('last-modified');
    r = await call(srv.base, 'GET', `/wallet/apple/v1/passes/${PASS_TYPE}/${serial}`, { headers: { ...auth, 'If-Modified-Since': lastModified } });
    check(r.status === 304, 'latest pass: 304 when unchanged', r.status);
    r = await call(srv.base, 'GET', `/wallet/apple/v1/passes/${PASS_TYPE}/${serial}`);
    check(r.status === 401, 'latest pass: no auth 401');
    r = await call(srv.base, 'POST', '/wallet/apple/v1/log', { json: { logs: ['test log line'] } });
    check(r.status === 200, 'log: 200');

    /* XP change -> diff -> APNs push */
    apns.goneTokens.add('dead0000dead0000');
    await sleep(1600);
    check(apns.hits.length === 0, 'no change: no push', apns.hits);
    await sleep(1100); // keep the next Last-Modified on a later second
    setXp(dir, 1550);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && apns.hits.length < 2) await sleep(100);
    check(apns.hits.length === 2, 'XP change: one push per registered device', apns.hits.length);
    const hit = apns.hits.find((h) => h.token === 'aaaa1111bbbb2222');
    check(hit && hit.path === '/3/device/aaaa1111bbbb2222' && hit.topic === PASS_TYPE && hit.body === '{}', 'push: /3/device/<token>, topic = pass type id, empty payload', hit);
    check(hit && hit.peerCn === `Pass Type ID: ${PASS_TYPE}`, 'push: TLS client cert is the pass cert', hit?.peerCn);
    await sleep(300);
    const store = JSON.parse(readFileSync(path.join(dir, 'wallet-apple.json'), 'utf8'));
    check(!store.devices[dev2] && store.devices[dev1], 'push: 410 Unregistered drops that device only');
    r = await call(srv.base, 'GET', `/wallet/apple/v1/devices/${dev1}/registrations/${PASS_TYPE}?passesUpdatedSince=${tag1}`);
    check(r.status === 200 && r.body.serialNumbers[0] === serial && Number(r.body.lastUpdated) > Number(tag1), 'serials since old tag: the changed pass', r.body);
    r = await call(srv.base, 'GET', `/wallet/apple/v1/passes/${PASS_TYPE}/${serial}`, { headers: { ...auth, 'If-Modified-Since': lastModified } });
    check(r.status === 200, 'latest pass: 200 after the change', r.status);
    const updated = r.status === 200 ? openPass(r.buf, tmp, 'updated').pass : null;
    check(updated?.storeCard.headerFields[0].value === '6' && updated?.storeCard.backFields[0].value === 'CASUAL RAVER III' && updated?.storeCard.secondaryFields[0].value === '1,550', 'updated pass: LEVEL 6, CASUAL RAVER III, 1,550 XP', updated?.storeCard);
    const stripBefore = readFileSync(path.join(first.dir, 'strip.png'));
    const stripAfter = updated ? readFileSync(path.join(tmp, 'updated', 'x', 'strip.png')) : Buffer.alloc(0);
    check(stripAfter.length > 0 && !stripBefore.equals(stripAfter), 'strip regenerates when XP / rank changes');
    check(updated?.storeCard.secondaryFields[0].changeMessage === 'XP NOW %@', 'updated pass: lock-screen change message');
    const hitsBefore = apns.hits.length;
    await sleep(2200);
    check(apns.hits.length === hitsBefore, 'after the push: no repeat pushes while unchanged', apns.hits.length);

    r = await call(srv.base, 'DELETE', regPath(dev1), { headers: auth });
    check(r.status === 200, 'unregister: 200');
    r = await call(srv.base, 'GET', `/wallet/apple/v1/devices/${dev1}/registrations/${PASS_TYPE}`);
    check(r.status === 204, 'unregister: no serials left');

    /* account delete */
    r = await call(srv.base, 'POST', regPath(dev1), { headers: auth, json: { pushToken: 'aaaa1111bbbb2222' } });
    r = await call(srv.base, 'DELETE', '/api/crew', { as: FAN });
    check(r.status === 200, 'account delete: 200', r.status);
    r = await call(srv.base, 'GET', `/wallet/apple/v1/passes/${PASS_TYPE}/${serial}`, { headers: auth });
    check(r.status === 401, 'account delete: pass updates stop (401)');
    r = await call(srv.base, 'GET', linkPath);
    check(r.status === 404, 'account delete: old add link 404');
    const after = JSON.parse(readFileSync(path.join(dir, 'wallet-apple.json'), 'utf8'));
    check(!after.passes[serial] && !Object.keys(after.devices).length, 'account delete: wallet rows removed');
    const log = srv.log();
    check(!log.includes(FAN) && !log.includes('BEGIN'), 'logs: no emails or key material');
    await srv.stop();
  } finally {
    apns.close();
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
