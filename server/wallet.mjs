// Apple Wallet crew pass (storeCard): crew rank, level, XP progress and the member QR.
//
// Everything is behind WALLET_LIVE (unset or 0 = off for every fan). WALLET_TEST_EMAILS
// (comma-separated) can use it while it is off. Nothing works until the pass certificate is
// configured (503 WALLET_NOT_CONFIGURED):
//   PASS_TYPE_ID          pass type identifier (default pass.com.recklessraves.crew)
//   WALLET_TEAM_ID        Apple team (default APPLE_TEAM_ID or XY99374YG6)
//   PASS_CERT_PATH        Pass Type ID certificate, PEM
//   PASS_KEY_PATH         its private key, PEM (PASS_KEY_PASSPHRASE if encrypted)
//   PASS_WWDR_PATH        Apple WWDR intermediate (G4), PEM
//   WALLET_SECRET         HMAC secret for serials, pass auth tokens and add links (falls back to AUTH_SECRET)
//   WALLET_WEB_SERVICE_BASE  public https origin for Wallet updates and add links (default https://go.recklessraves.co.uk)
//   WALLET_QR_TEMPLATE    member QR text, {handle} is replaced (default recklessraves://profile/{handle})
//   WALLET_APNS_HOST      default api.push.apple.com (checks point it at a local HTTP/2 server)
//   WALLET_SYNC_MS        XP diff interval, default 45000 (the XP Sheet refresh window)
//
// Routes:
//   GET  /wallet/apple/status                 { live, configured, tester? } (Bearer optional)
//   GET  /wallet/apple/pass                   the signed .pkpass for the signed-in fan (Bearer)
//   POST /wallet/apple/link                   { url, expiresAt } short-lived add link (Bearer), or
//                                             X-Admin-Key + { email, ttlHours<=72 } for emails
//   GET  /wallet/apple/add?t=<token>          the .pkpass from a signed link (no header needed)
//   PassKit web service (webServiceURL = <base>/wallet/apple):
//   POST|DELETE /wallet/apple/v1/devices/<device>/registrations/<passTypeId>/<serial>
//   GET  /wallet/apple/v1/devices/<device>/registrations/<passTypeId>?passesUpdatedSince=<tag>
//   GET  /wallet/apple/v1/passes/<passTypeId>/<serial>
//   POST /wallet/apple/v1/log
//
// Storage: DATA_DIR/wallet-apple.json. Emails never leave the server: the serial and the link
// token are HMACs, not the email.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { connect as http2connect } from 'node:http2';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PKPass } from 'passkit-generator';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
const here = path.dirname(fileURLToPath(import.meta.url));

/** Bump to make every registered pass refresh after a design change. */
export const WALLET_DESIGN = 1;
/** Wallet update + add-link origin. Must be HTTPS and must keep working for as long as passes are installed. */
export const DEFAULT_WEB_SERVICE_BASE = 'https://go.recklessraves.co.uk';
const LINK_TTL_MS = 15 * 60 * 1000;
const ADMIN_LINK_MAX_HOURS = 72;
const SERIAL_RE = /^RC[A-Za-z0-9_-]{22}$/;
const DEVICE_RE = /^[A-Za-z0-9._-]{1,128}$/;
const PUSH_TOKEN_RE = /^[A-Za-z0-9]{8,200}$/;

const truthy = (value) => /^(1|true|yes|on)$/i.test(String(value || '').trim());
export const walletLive = () => truthy(process.env.WALLET_LIVE);
const testEmails = () =>
  new Set(
    String(process.env.WALLET_TEST_EMAILS || '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
export const passTypeId = () => (process.env.PASS_TYPE_ID || '').trim() || 'pass.com.recklessraves.crew';
const teamId = () => (process.env.WALLET_TEAM_ID || process.env.APPLE_TEAM_ID || '').trim() || 'XY99374YG6';

const staticImages = (() => {
  const out = {};
  for (const name of ['icon.png', 'icon@2x.png', 'icon@3x.png', 'logo.png', 'logo@2x.png', 'logo@3x.png']) {
    try {
      out[name] = readFileSync(path.join(here, 'wallet', name));
    } catch {
      // missing art: the pass still needs icon.png, checked in loadCerts
    }
  }
  return out;
})();

function readPem(envName) {
  const file = (process.env[envName] || '').trim();
  if (!file || !existsSync(file)) return null;
  try {
    const text = readFileSync(file, 'utf8');
    return text.includes('-----BEGIN') ? text : null;
  } catch {
    return null;
  }
}

/** Signer cert, key and WWDR from the secret files, or null when any is missing. Never logged. */
function loadCerts() {
  const signerCert = readPem('PASS_CERT_PATH');
  const signerKey = readPem('PASS_KEY_PATH');
  const wwdr = readPem('PASS_WWDR_PATH');
  if (!signerCert || !signerKey || !wwdr || !staticImages['icon.png']) return null;
  const certs = { signerCert, signerKey, wwdr };
  const passphrase = process.env.PASS_KEY_PASSPHRASE;
  if (passphrase) certs.signerKeyPassphrase = passphrase;
  return certs;
}
export const walletConfigured = () => Boolean(loadCerts());

const fmt = (n) => Math.max(0, Math.floor(Number(n) || 0)).toLocaleString('en-GB');

/**
 * deps: { dataDir, secret, readSession, normalizeEmail, validEmail, existingAccount, xpFor, standing,
 *   crewConfig, handleOf, isRevoked?, rateLimited, clientIp, adminKeyOk, sendJson, publicOrigin, now? }
 */
export function createWallet(deps) {
  const { dataDir, readSession, normalizeEmail, validEmail, existingAccount, xpFor, standing, crewConfig, handleOf, rateLimited, clientIp, adminKeyOk, sendJson, publicOrigin } = deps;
  const now = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
  const secret = () => (process.env.WALLET_SECRET || '').trim() || deps.secret;
  const storePath = path.join(dataDir, 'wallet-apple.json');
  const mac = (text, n = 43) => createHmac('sha256', secret()).update(text).digest('base64url').slice(0, n);

  /* store: { passes: { serial: { email, issuedAt, updatedAt, snap } },
   *          devices: { deviceLibraryId: { pushToken, serials: { serial: isoAt } } } } */
  let store = { passes: {}, devices: {} };
  try {
    const raw = JSON.parse(readFileSync(storePath, 'utf8'));
    if (raw && typeof raw === 'object') store = { passes: raw.passes || {}, devices: raw.devices || {} };
  } catch {
    // first run
  }
  function save() {
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${storePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(store));
    renameSync(tmp, storePath);
  }

  const serialFor = (email) => `RC${mac(`wallet-serial:${normalizeEmail(email)}`, 22)}`;
  const authTokenFor = (serial) => mac(`wallet-auth:${serial}`, 40);
  const sameText = (a, b) => {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && timingSafeEqual(x, y);
  };
  const openFor = (email) => walletLive() || testEmails().has(normalizeEmail(email));
  // Baked into every installed pass, so it defaults to the stable custom domain (HTTPS), not the request host.
  const publicBase = () => (process.env.WALLET_WEB_SERVICE_BASE || '').trim().replace(/\/$/, '') || DEFAULT_WEB_SERVICE_BASE;
  const webServiceBase = () => `${publicBase()}/wallet/apple`;

  /** What the pass shows; a change here is what triggers an APNs update. */
  function snapshot(email) {
    const xp = Math.max(0, Math.floor(Number(xpFor(email)) || 0));
    const { level, crew } = standing(xp);
    const cfg = crewConfig();
    const ranks = cfg.ranks || [];
    const rank = ranks.find((item) => item.level === level) || ranks[0] || { xp: 0, step: 'I' };
    const next = ranks.find((item) => item.level === level + 1) || null;
    const crewRow = (cfg.crews || [])[crew] || {};
    return {
      v: WALLET_DESIGN,
      xp,
      level,
      crew,
      rank: `${String(crewRow.name || 'FRESHER').toUpperCase()} ${rank.step || ''}`.trim(),
      levelXp: rank.xp || 0,
      nextXp: next ? next.xp : null,
      merch: crewRow.merchPercent || 0,
      handle: handleOf(email) || null,
    };
  }

  function ensurePass(email) {
    const key = normalizeEmail(email);
    const serial = serialFor(key);
    if (!store.passes[serial]) {
      store.passes[serial] = { email: key, issuedAt: now(), updatedAt: now(), snap: snapshot(key) };
      save();
    }
    return serial;
  }

  const qrText = (handle) => (process.env.WALLET_QR_TEMPLATE || 'recklessraves://profile/{handle}').replace('{handle}', encodeURIComponent(handle));

  /** pass.json for one fan. B&W, ALL CAPS. */
  function passJson(serial, snap, req) {
    const nextLevel = snap.nextXp === null ? null : snap.level + 1;
    const left = snap.nextXp === null ? 0 : Math.max(0, snap.nextXp - snap.xp);
    const json = {
      formatVersion: 1,
      passTypeIdentifier: passTypeId(),
      teamIdentifier: teamId(),
      serialNumber: serial,
      authenticationToken: authTokenFor(serial),
      webServiceURL: webServiceBase(),
      organizationName: 'RECKLESS RAVES',
      description: 'RECKLESS CREW MEMBER PASS',
      logoText: 'RECKLESS CREW',
      foregroundColor: 'rgb(255, 255, 255)',
      backgroundColor: 'rgb(0, 0, 0)',
      labelColor: 'rgb(255, 255, 255)',
      sharingProhibited: true,
      storeCard: {
        headerFields: [{ key: 'level', label: 'LEVEL', value: String(snap.level), changeMessage: 'YOU HIT LEVEL %@' }],
        primaryFields: [{ key: 'rank', label: 'CREW RANK', value: snap.rank, changeMessage: 'NEW CREW RANK: %@' }],
        secondaryFields: [
          { key: 'xp', label: 'XP', value: fmt(snap.xp), changeMessage: 'XP NOW %@' },
          nextLevel
            ? { key: 'next', label: `TO LEVEL ${nextLevel}`, value: `${fmt(left)} XP`, textAlignment: 'PKTextAlignmentRight' }
            : { key: 'next', label: 'TOP LEVEL', value: 'MAXED', textAlignment: 'PKTextAlignmentRight' },
        ],
        auxiliaryFields: [
          { key: 'member', label: 'MEMBER', value: snap.handle ? `@${snap.handle}` : 'SET YOUR CREW HANDLE' },
          { key: 'discount', label: 'CREW DISCOUNT', value: snap.merch ? `${snap.merch}% OFF` : 'LEVEL 4 UNLOCKS 5%', textAlignment: 'PKTextAlignmentRight' },
        ],
        backFields: [
          { key: 'progress', label: 'XP PROGRESS', value: nextLevel ? `${fmt(snap.xp)} / ${fmt(snap.nextXp)} XP. ${fmt(left)} XP TO LEVEL ${nextLevel}.` : `${fmt(snap.xp)} XP. TOP LEVEL.` },
          { key: 'earn', label: 'EARN XP', value: 'TICKETS, MERCH, CHECK-INS, CODES AND THE GAME. YOUR PASS UPDATES ITSELF.' },
          { key: 'qr', label: 'MEMBER QR', value: snap.handle ? 'SHOW THIS TO THE RECKLESS TEAM TO PULL UP YOUR CREW PROFILE.' : 'SET A CREW HANDLE IN THE RECKLESS APP TO GET YOUR MEMBER QR.' },
          { key: 'crew', label: 'YOUR CREW PAGE', value: 'https://www.recklessraves.co.uk/crew' },
        ],
      },
    };
    if (snap.handle) json.barcodes = [{ format: 'PKBarcodeFormatQR', message: qrText(snap.handle), messageEncoding: 'iso-8859-1', altText: `@${snap.handle}` }];
    return json;
  }

  const stripCache = new Map();
  /** XP progress strip (375x144 points): a white outlined bar, filled to this level's progress. No text. */
  async function strips(snap) {
    const progress = snap.nextXp === null ? 1 : Math.min(1, Math.max(0, (snap.xp - snap.levelXp) / Math.max(1, snap.nextXp - snap.levelXp)));
    const key = Math.round(progress * 200);
    if (stripCache.has(key)) return stripCache.get(key);
    const out = {};
    for (const [scale, name] of [[1, 'strip.png'], [2, 'strip@2x.png'], [3, 'strip@3x.png']]) {
      const w = 375 * scale;
      const h = 144 * scale;
      const x = 16 * scale;
      const barW = w - 2 * x;
      const barH = 14 * scale;
      const y = h - 26 * scale;
      const line = Math.max(1, Math.round(1.5 * scale));
      const ticks = Array.from({ length: 9 }, (_, i) => {
        const tx = x + Math.round(((i + 1) * barW) / 10);
        return `<rect x="${tx}" y="${y - 6 * scale}" width="${line}" height="${4 * scale}" fill="#fff"/>`;
      }).join('');
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
<rect width="${w}" height="${h}" fill="#000"/>
${ticks}
<rect x="${x + line / 2}" y="${y + line / 2}" width="${barW - line}" height="${barH - line}" fill="none" stroke="#fff" stroke-width="${line}"/>
<rect x="${x}" y="${y}" width="${Math.round(barW * progress)}" height="${barH}" fill="#fff"/>
</svg>`;
      out[name] = await sharp(Buffer.from(svg)).png().toBuffer();
    }
    stripCache.set(key, out);
    return out;
  }

  async function buildPass(serial, req) {
    const certs = loadCerts();
    if (!certs) {
      const error = new Error('WALLET_NOT_CONFIGURED');
      error.code = 'WALLET_NOT_CONFIGURED';
      throw error;
    }
    const row = store.passes[serial];
    const snap = snapshot(row.email);
    if (JSON.stringify(snap) !== JSON.stringify(row.snap)) {
      row.snap = snap;
      row.updatedAt = now();
      save();
    }
    const buffers = { ...staticImages, ...(await strips(snap)), 'pass.json': Buffer.from(JSON.stringify(passJson(serial, snap, req))) };
    const pass = new PKPass(buffers, certs);
    return pass.getAsBuffer();
  }

  function sendPass(res, buffer, lastModified) {
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.pkpass',
      'Content-Disposition': 'attachment; filename="reckless-crew.pkpass"',
      'Content-Length': buffer.length,
      'Cache-Control': 'no-store',
      'Last-Modified': new Date(lastModified).toUTCString(),
    });
    res.end(buffer);
  }

  function json(res, status, payload) {
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, status, payload);
  }

  function page(res, status, title, line) {
    const body = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RECKLESS CREW</title></head><body style="margin:0;background:#000;color:#fff;font-family:-apple-system,Helvetica,Arial,sans-serif;text-transform:uppercase;text-align:center;padding:64px 24px;letter-spacing:.06em"><h1 style="font-size:20px">${title}</h1><p style="font-size:14px;line-height:1.6">${line}</p><p><a style="color:#fff" href="https://www.recklessraves.co.uk/crew">OPEN /CREW</a></p></body></html>`;
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  /* ---------- add links ---------- */
  function mintLink(email, ttlMs, req) {
    const serial = ensurePass(email);
    const exp = Math.floor((now() + ttlMs) / 1000);
    const body = `w1.${serial}.${exp.toString(36)}`;
    const token = `${body}.${mac(`wallet-add:${body}`, 32)}`;
    return { url: `${publicBase()}/wallet/apple/add?t=${token}`, expiresAt: new Date(exp * 1000).toISOString() };
  }

  /** { serial } or { error: 'LINK' | 'LINK_EXPIRED' } */
  function readLink(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 4 || parts[0] !== 'w1' || !SERIAL_RE.test(parts[1]) || !/^[0-9a-z]{1,10}$/.test(parts[2])) return { error: 'LINK' };
    const body = parts.slice(0, 3).join('.');
    if (!sameText(parts[3], mac(`wallet-add:${body}`, 32))) return { error: 'LINK' };
    if (parseInt(parts[2], 36) * 1000 < now()) return { error: 'LINK_EXPIRED' };
    if (!store.passes[parts[1]]) return { error: 'LINK' };
    return { serial: parts[1] };
  }

  /* ---------- PassKit web service ---------- */
  /** The pass row for an `Authorization: ApplePass <token>` request, or null. */
  function authedPass(req, ptid, serial) {
    if (ptid !== passTypeId() || !SERIAL_RE.test(serial)) return null;
    const header = String(req.headers.authorization || '');
    const match = header.match(/^ApplePass\s+(\S+)$/i);
    if (!match || !sameText(match[1], authTokenFor(serial))) return null;
    const row = store.passes[serial];
    if (!row || !openFor(row.email)) return null;
    return row;
  }

  function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size <= limit) chunks.push(chunk);
      });
      req.on('end', () => {
        if (size > limit) return resolve(null);
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
        } catch {
          resolve(null);
        }
      });
      req.on('error', () => resolve(null));
    });
  }

  async function registerDevice(req, res, device, ptid, serial) {
    const row = authedPass(req, ptid, serial);
    if (!row) return void res.writeHead(401).end();
    const body = await readBody(req);
    const pushToken = String(body?.pushToken || '');
    if (!DEVICE_RE.test(device) || !PUSH_TOKEN_RE.test(pushToken)) return void res.writeHead(400).end();
    const entry = (store.devices[device] ||= { pushToken, serials: {} });
    entry.pushToken = pushToken;
    const fresh = !entry.serials[serial];
    entry.serials[serial] = new Date(now()).toISOString();
    save();
    res.writeHead(fresh ? 201 : 200).end();
  }

  function unregisterDevice(req, res, device, ptid, serial) {
    const row = authedPass(req, ptid, serial);
    if (!row) return void res.writeHead(401).end();
    const entry = store.devices[device];
    if (entry?.serials?.[serial]) {
      delete entry.serials[serial];
      if (!Object.keys(entry.serials).length) delete store.devices[device];
      save();
    }
    res.writeHead(200).end();
  }

  function serialsSince(res, device, ptid, url) {
    if (ptid !== passTypeId() || !DEVICE_RE.test(device)) return void res.writeHead(404).end();
    const entry = store.devices[device];
    const since = Number(url.searchParams.get('passesUpdatedSince')) || 0;
    const rows = Object.keys(entry?.serials || {})
      .map((serial) => [serial, store.passes[serial]])
      .filter(([, row]) => row && openFor(row.email));
    if (!rows.length) return void res.writeHead(204).end();
    const changed = rows.filter(([, row]) => row.updatedAt > since);
    if (!changed.length) return void res.writeHead(204).end();
    const lastUpdated = String(Math.max(...rows.map(([, row]) => row.updatedAt)));
    json(res, 200, { serialNumbers: changed.map(([serial]) => serial), lastUpdated });
  }

  async function latestPass(req, res, ptid, serial) {
    const row = authedPass(req, ptid, serial);
    if (!row) return void res.writeHead(401).end();
    const since = Date.parse(String(req.headers['if-modified-since'] || ''));
    const snap = snapshot(row.email);
    if (JSON.stringify(snap) !== JSON.stringify(row.snap)) {
      row.snap = snap;
      row.updatedAt = now();
      save();
    }
    // Last-Modified has 1 s resolution.
    if (Number.isFinite(since) && Math.floor(row.updatedAt / 1000) * 1000 <= since) return void res.writeHead(304).end();
    try {
      sendPass(res, await buildPass(serial, req), row.updatedAt);
    } catch (error) {
      console.error('Wallet pass build', error?.code || (error instanceof Error ? error.message : 'error'));
      res.writeHead(error?.code === 'WALLET_NOT_CONFIGURED' ? 503 : 500).end();
    }
  }

  async function logs(req, res) {
    const body = await readBody(req);
    for (const line of (Array.isArray(body?.logs) ? body.logs : []).slice(0, 5)) console.log(`Wallet device log: ${String(line).slice(0, 300)}`);
    res.writeHead(200).end();
  }

  /* ---------- APNs pass updates ---------- */
  let pushing = Promise.resolve();
  /** Sends the empty pass-update push to each token (topic = pass type id, TLS client cert = pass cert). */
  async function pushTokens(tokens) {
    const certs = loadCerts();
    if (!certs || !tokens.length) return { sent: 0, gone: [] };
    const host = (process.env.WALLET_APNS_HOST || '').trim() || 'api.push.apple.com';
    const caPath = (process.env.WALLET_APNS_CA_PATH || '').trim();
    const options = { cert: certs.signerCert, key: certs.signerKey };
    if (certs.signerKeyPassphrase) options.passphrase = certs.signerKeyPassphrase;
    if (caPath && existsSync(caPath)) options.ca = readFileSync(caPath, 'utf8');
    const gone = [];
    let sent = 0;
    const session = http2connect(`https://${host}`, options);
    session.on('error', (error) => console.error('Wallet APNs session', error instanceof Error ? error.message : error));
    try {
      for (const token of tokens) {
        const status = await new Promise((resolve) => {
          const request = session.request({ ':method': 'POST', ':path': `/3/device/${token}`, 'apns-topic': passTypeId(), 'content-type': 'application/json' });
          let code = 0;
          request.on('response', (headers) => (code = Number(headers[':status']) || 0));
          request.on('error', () => resolve(0));
          request.on('close', () => resolve(code));
          request.setTimeout(10000, () => request.close());
          request.resume();
          request.end('{}');
        });
        if (status === 200) sent += 1;
        else if (status === 410 || status === 400) gone.push(token);
        else console.error(`Wallet APNs ${status || 'no response'}`);
      }
    } finally {
      session.close();
    }
    return { sent, gone };
  }

  /**
   * Diffs each registered pass against the live XP ledger, level, rank and handle. Changed passes get a
   * new updatedAt (the tag Wallet asks with) and one push per registered device. Called after each
   * XP Sheet refresh and on the WALLET_SYNC_MS tick.
   */
  function sync() {
    const run = pushing.then(async () => {
      const registered = new Map();
      for (const [device, entry] of Object.entries(store.devices)) {
        for (const serial of Object.keys(entry.serials || {})) {
          if (!registered.has(serial)) registered.set(serial, []);
          registered.get(serial).push(device);
        }
      }
      const tokens = new Set();
      let changed = 0;
      for (const [serial, devices] of registered) {
        const row = store.passes[serial];
        if (!row || !openFor(row.email)) continue;
        const snap = snapshot(row.email);
        if (JSON.stringify(snap) === JSON.stringify(row.snap)) continue;
        row.snap = snap;
        row.updatedAt = now();
        changed += 1;
        for (const device of devices) if (store.devices[device]?.pushToken) tokens.add(store.devices[device].pushToken);
      }
      if (!changed) return { changed: 0, sent: 0 };
      save();
      const { sent, gone } = await pushTokens([...tokens]);
      if (gone.length) {
        for (const [device, entry] of Object.entries(store.devices)) if (gone.includes(entry.pushToken)) delete store.devices[device];
        save();
      }
      console.log(`Wallet sync: ${changed} pass(es) changed, ${sent} push(es) sent${gone.length ? `, ${gone.length} gone` : ''}`);
      return { changed, sent };
    });
    pushing = run.catch((error) => {
      console.error('Wallet sync', error instanceof Error ? error.message : error);
    });
    return run;
  }

  const hasRegistrations = () => Object.keys(store.devices).length > 0;

  /** Account deleted: drop the pass row and its registrations (links and updates stop working). */
  function forget(email) {
    const serial = serialFor(normalizeEmail(email));
    if (!store.passes[serial]) return;
    delete store.passes[serial];
    for (const [device, entry] of Object.entries(store.devices)) {
      if (entry.serials?.[serial]) delete entry.serials[serial];
      if (!Object.keys(entry.serials || {}).length) delete store.devices[device];
    }
    save();
  }

  /* ---------- routes ---------- */
  function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/wallet/apple/')) return false;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key' });
      res.end();
      return true;
    }

    const ws = p.match(/^\/wallet\/apple\/v1\/(.+)$/);
    if (ws) {
      const parts = ws[1].split('/').map((part) => decodeURIComponent(part));
      if (parts[0] === 'devices' && parts[2] === 'registrations' && parts.length === 5) {
        if (req.method === 'POST') void registerDevice(req, res, parts[1], parts[3], parts[4]);
        else if (req.method === 'DELETE') unregisterDevice(req, res, parts[1], parts[3], parts[4]);
        else res.writeHead(405).end();
        return true;
      }
      if (parts[0] === 'devices' && parts[2] === 'registrations' && parts.length === 4 && req.method === 'GET') {
        serialsSince(res, parts[1], parts[3], url);
        return true;
      }
      if (parts[0] === 'passes' && parts.length === 3 && req.method === 'GET') {
        void latestPass(req, res, parts[1], parts[2]);
        return true;
      }
      if (parts[0] === 'log' && parts.length === 1 && req.method === 'POST') {
        void logs(req, res);
        return true;
      }
      res.writeHead(404).end();
      return true;
    }

    if (p === '/wallet/apple/status' && req.method === 'GET') {
      const email = readSession(req.headers.authorization);
      const tester = Boolean(email && testEmails().has(email));
      json(res, 200, { ok: true, live: walletLive() || tester, configured: walletConfigured(), ...(tester ? { tester: true } : {}) });
      return true;
    }

    if (p === '/wallet/apple/pass' && req.method === 'GET') {
      const email = readSession(req.headers.authorization);
      if (!email || !existingAccount(email)) return json(res, 401, { ok: false, error: 'SESSION' }), true;
      if (!openFor(email)) return json(res, 403, { ok: false, error: 'WALLET_OFF' }), true;
      if (!walletConfigured()) return json(res, 503, { ok: false, error: 'WALLET_NOT_CONFIGURED' }), true;
      if (rateLimited(`wallet-pass:email:${email}`, 20, 10 * 60 * 1000)) return json(res, 429, { ok: false, error: 'RATE' }), true;
      const serial = ensurePass(email);
      void buildPass(serial, req)
        .then((buffer) => sendPass(res, buffer, store.passes[serial].updatedAt))
        .catch((error) => {
          console.error('Wallet pass build', error?.code || (error instanceof Error ? error.message : 'error'));
          if (!res.headersSent) json(res, 500, { ok: false, error: 'SERVER' });
        });
      return true;
    }

    if (p === '/wallet/apple/link' && req.method === 'POST') {
      void (async () => {
        const adminKey = req.headers['x-admin-key'];
        if (adminKey !== undefined) {
          if (!adminKeyOk(String(adminKey))) return json(res, 401, { ok: false, error: 'ADMIN' });
          const body = await readBody(req, 8 * 1024);
          const email = normalizeEmail(body?.email);
          if (!validEmail(email) || !existingAccount(email)) return json(res, 404, { ok: false, error: 'ACCOUNT' });
          if (!openFor(email)) return json(res, 403, { ok: false, error: 'WALLET_OFF' });
          if (!walletConfigured()) return json(res, 503, { ok: false, error: 'WALLET_NOT_CONFIGURED' });
          const hours = Math.min(ADMIN_LINK_MAX_HOURS, Math.max(1, Math.floor(Number(body?.ttlHours) || 48)));
          return json(res, 200, { ok: true, ...mintLink(email, hours * 60 * 60 * 1000, req) });
        }
        const email = readSession(req.headers.authorization);
        if (!email || !existingAccount(email)) return json(res, 401, { ok: false, error: 'SESSION' });
        if (!openFor(email)) return json(res, 403, { ok: false, error: 'WALLET_OFF' });
        if (!walletConfigured()) return json(res, 503, { ok: false, error: 'WALLET_NOT_CONFIGURED' });
        if (rateLimited(`wallet-link:email:${email}`, 20, 10 * 60 * 1000) || rateLimited(`wallet-link:ip:${clientIp(req)}`, 60, 10 * 60 * 1000)) {
          return json(res, 429, { ok: false, error: 'RATE' });
        }
        return json(res, 200, { ok: true, ...mintLink(email, LINK_TTL_MS, req) });
      })().catch(() => {
        if (!res.headersSent) json(res, 500, { ok: false, error: 'SERVER' });
      });
      return true;
    }

    if (p === '/wallet/apple/add' && (req.method === 'GET' || req.method === 'HEAD')) {
      if (rateLimited(`wallet-add:ip:${clientIp(req)}`, 60, 10 * 60 * 1000)) return page(res, 429, 'SLOW DOWN', 'TOO MANY TRIES. WAIT A FEW MINUTES.'), true;
      const link = readLink(url.searchParams.get('t'));
      if (link.error === 'LINK_EXPIRED') return page(res, 410, 'LINK EXPIRED', 'OPEN YOUR CREW PAGE AND TAP ADD TO APPLE WALLET AGAIN.'), true;
      const row = link.serial ? store.passes[link.serial] : null;
      if (!row || !existingAccount(row.email)) return page(res, 404, 'LINK NOT VALID', 'OPEN YOUR CREW PAGE AND TAP ADD TO APPLE WALLET AGAIN.'), true;
      if (!openFor(row.email)) return page(res, 404, 'COMING SOON', 'THE RECKLESS CREW WALLET PASS IS NOT LIVE YET.'), true;
      if (!walletConfigured()) return page(res, 503, 'NOT READY', 'THE WALLET PASS IS NOT SET UP YET. TRY AGAIN SOON.'), true;
      void buildPass(link.serial, req)
        .then((buffer) => {
          if (req.method === 'HEAD') {
            res.writeHead(200, { 'Content-Type': 'application/vnd.apple.pkpass', 'Cache-Control': 'no-store' });
            res.end();
          } else sendPass(res, buffer, row.updatedAt);
        })
        .catch((error) => {
          console.error('Wallet pass build', error?.code || (error instanceof Error ? error.message : 'error'));
          if (!res.headersSent) page(res, 500, 'SOMETHING BROKE', 'TRY AGAIN IN A MINUTE.');
        });
      return true;
    }

    json(res, 404, { ok: false, error: 'NOT_FOUND' });
    return true;
  }

  return { handle, sync, forget, hasRegistrations, serialFor, authTokenFor, _store: () => store };
}
