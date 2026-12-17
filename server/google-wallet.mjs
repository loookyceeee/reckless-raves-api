// Google Wallet crew pass (Generic pass): the Android twin of the Apple Wallet pass in wallet.mjs.
//
// Same data as the Apple pass (crew rank, level, XP, XP left, crew discount, member QR from the crew
// handle), same B&W ALL CAPS look (the hero image is the Apple strip, rendered by wallet/strip.mjs).
//
// Everything is behind GOOGLE_WALLET_LIVE (unset or 0 = off for every fan). GOOGLE_WALLET_TEST_EMAILS
// (comma-separated) can use it while it is off. Nothing works until it is configured
// (503 GOOGLE_WALLET_NOT_CONFIGURED):
//   GOOGLE_WALLET_ISSUER_ID     issuer id from the Google Pay & Wallet Console (digits)
//   GOOGLE_WALLET_SA_PATH       service account key JSON file (Render secret file), or
//   GOOGLE_WALLET_SA_JSON       the same JSON inline. The account must be a user on the issuer.
//   GOOGLE_WALLET_CLASS_SUFFIX  class id suffix (default reckless_crew), class id = <issuer>.<suffix>
//   WALLET_SECRET               HMAC secret for object ids and hero image URLs (falls back to AUTH_SECRET)
//   WALLET_WEB_SERVICE_BASE     public https origin for the hero/logo images (default https://go.recklessraves.co.uk)
//   WALLET_QR_TEMPLATE          member QR text, {handle} is replaced (default recklessraves://profile/{handle})
//   GOOGLE_WALLET_API_BASE      default https://walletobjects.googleapis.com (checks point it at a local server)
//   GOOGLE_WALLET_TOKEN_URL     default https://oauth2.googleapis.com/token
//
// Routes:
//   GET  /wallet/google/status        { live, configured, tester? } (Bearer optional)
//   POST /wallet/google/link          { url } "Add to Google Wallet" save link (Bearer), or
//                                     X-Admin-Key + { email } for emails
//   GET  /wallet/google/hero.png?d=&s= the per-fan hero image (signed, cacheable; Google fetches it)
//   GET  /wallet/google/logo.png      the Reckless logo (circle-cropped by Google)
//
// Link flow: upsert the class and the fan's object over the REST API, then sign a savetowallet JWT
// (RS256, service account key) that only references the object id, so the link stays short.
// Updates: Google Wallet has no device registration. After each XP Sheet refresh (and on the
// WALLET_SYNC_MS tick) each pass with a link is diffed (same snapshot as Apple) and changed ones are
// PUT to the API; Google pushes the change to the phone. A 404 means the fan never saved it: skipped
// until they mint a new link.
//
// Storage: DATA_DIR/wallet-google.json. Emails never leave the server: the object id is an HMAC.
import { createHmac, createSign, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderStrips, stripKey } from './wallet/strip.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Bump to re-PUT every object (and the class) after a design change. */
export const GOOGLE_WALLET_DESIGN = 1;
const DEFAULT_BASE = 'https://go.recklessraves.co.uk';
const SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';
const SUFFIX_RE = /^GC[A-Za-z0-9_-]{22}$/;

const truthy = (value) => /^(1|true|yes|on)$/i.test(String(value || '').trim());
export const googleWalletLive = () => truthy(process.env.GOOGLE_WALLET_LIVE);
const testEmails = () =>
  new Set(
    String(process.env.GOOGLE_WALLET_TEST_EMAILS || '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
const issuerId = () => {
  const id = String(process.env.GOOGLE_WALLET_ISSUER_ID || '').trim();
  return /^\d{5,25}$/.test(id) ? id : '';
};
const classSuffix = () => {
  const s = String(process.env.GOOGLE_WALLET_CLASS_SUFFIX || '').trim();
  return /^[A-Za-z0-9._-]{1,60}$/.test(s) ? s : 'reckless_crew';
};
const apiBase = () => (process.env.GOOGLE_WALLET_API_BASE || '').trim().replace(/\/$/, '') || 'https://walletobjects.googleapis.com';
const tokenUrl = () => (process.env.GOOGLE_WALLET_TOKEN_URL || '').trim() || 'https://oauth2.googleapis.com/token';

/** { client_email, private_key } from the secret file or inline JSON, or null. Never logged. */
function loadKey() {
  let text = '';
  const file = (process.env.GOOGLE_WALLET_SA_PATH || '').trim();
  if (file && existsSync(file)) {
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      text = '';
    }
  }
  if (!text) text = String(process.env.GOOGLE_WALLET_SA_JSON || '').trim();
  if (!text) return null;
  try {
    const key = JSON.parse(text);
    if (typeof key?.client_email !== 'string' || typeof key?.private_key !== 'string' || !key.private_key.includes('PRIVATE KEY')) return null;
    return { client_email: key.client_email, private_key: key.private_key };
  } catch {
    return null;
  }
}
export const googleWalletConfigured = () => Boolean(issuerId() && loadKey());

const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
function signJwt(claims, key) {
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64(claims);
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  return unsigned + '.' + signer.sign(key.private_key, 'base64url');
}

const fmt = (n) => Math.max(0, Math.floor(Number(n) || 0)).toLocaleString('en-GB');
const ls = (value) => ({ defaultValue: { language: 'en-GB', value: String(value) } });

let logoPng = null;
try {
  logoPng = readFileSync(path.join(here, 'wallet', 'google-logo.png'));
} catch {
  logoPng = null;
}

/**
 * deps: { dataDir, secret, snapshot(email), readSession, normalizeEmail, validEmail, existingAccount,
 *   rateLimited, clientIp, adminKeyOk, sendJson, now?, fetch? }
 * snapshot is the Apple pass snapshot (wallet.mjs), so both passes always show the same numbers.
 */
export function createGoogleWallet(deps) {
  const { dataDir, snapshot, readSession, normalizeEmail, validEmail, existingAccount, rateLimited, clientIp, adminKeyOk, sendJson } = deps;
  const now = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
  const doFetch = deps.fetch || ((...args) => fetch(...args));
  const secret = () => (process.env.WALLET_SECRET || '').trim() || deps.secret;
  const storePath = path.join(dataDir, 'wallet-google.json');
  const mac = (text, n = 43) => createHmac('sha256', secret()).update(text).digest('base64url').slice(0, n);
  const sameText = (a, b) => {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && timingSafeEqual(x, y);
  };

  /* store: { passes: { suffix: { email, issuedAt, updatedAt, snap, saved: null|false|true } }, classDesign } */
  let store = { passes: {}, classDesign: 0 };
  try {
    const raw = JSON.parse(readFileSync(storePath, 'utf8'));
    if (raw && typeof raw === 'object') store = { passes: raw.passes || {}, classDesign: Number(raw.classDesign) || 0 };
  } catch {
    // first run
  }
  function save() {
    mkdirSync(dataDir, { recursive: true });
    const tmp = storePath + '.tmp';
    writeFileSync(tmp, JSON.stringify(store));
    renameSync(tmp, storePath);
  }

  const openFor = (email) => googleWalletLive() || testEmails().has(normalizeEmail(email));
  const publicBase = () => (process.env.WALLET_WEB_SERVICE_BASE || '').trim().replace(/\/$/, '') || DEFAULT_BASE;
  const suffixFor = (email) => 'GC' + mac('gwallet-object:' + normalizeEmail(email), 22);
  const classId = () => issuerId() + '.' + classSuffix();
  const objectId = (suffix) => issuerId() + '.' + suffix;
  const qrText = (handle) => (process.env.WALLET_QR_TEMPLATE || 'recklessraves://profile/{handle}').replace('{handle}', encodeURIComponent(handle));

  /* ---------- access token (service account, JWT bearer) ---------- */
  let cachedToken = null;
  async function accessToken() {
    const key = loadKey();
    if (!key) throw Object.assign(new Error('GOOGLE_WALLET_NOT_CONFIGURED'), { code: 'GOOGLE_WALLET_NOT_CONFIGURED' });
    if (cachedToken && cachedToken.email === key.client_email && cachedToken.exp - 60_000 > Date.now()) return cachedToken.token;
    const iat = Math.floor(Date.now() / 1000);
    const assertion = signJwt({ iss: key.client_email, scope: SCOPE, aud: tokenUrl(), iat, exp: iat + 3600 }, key);
    const response = await doFetch(tokenUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) throw Object.assign(new Error('Google token ' + response.status), { code: 'GOOGLE_WALLET_AUTH' });
    cachedToken = { token: data.access_token, exp: Date.now() + (Number(data.expires_in) || 3600) * 1000, email: key.client_email };
    return cachedToken.token;
  }

  /** REST call to the Wallet API. Returns { status, data }. Never throws on HTTP errors. */
  async function api(method, pathname, body) {
    const token = await accessToken();
    const response = await doFetch(apiBase() + '/walletobjects/v1' + pathname, {
      method,
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data };
  }

  /* ---------- pass design ---------- */
  function heroUrl(snap) {
    const d = b64({ r: snap.rank, l: snap.level, x: snap.xp, lx: snap.levelXp, n: snap.nextXp, m: snap.merch || 0 });
    return publicBase() + '/wallet/google/hero.png?d=' + d + '&s=' + mac('gwallet-hero:' + d, 22);
  }

  /** The Generic class: front row LEVEL | XP, B&W, one holder (all their devices). */
  function classJson() {
    const field = (id) => ({ firstValue: { fields: [{ fieldPath: "object.textModulesData['" + id + "']" }] } });
    return {
      id: classId(),
      multipleDevicesAndHoldersAllowedStatus: 'ONE_USER_ALL_DEVICES',
      classTemplateInfo: {
        cardTemplateOverride: {
          cardRowTemplateInfos: [{ twoItems: { startItem: field('level'), endItem: field('xp') } }],
        },
      },
    };
  }

  /** The fan's Generic object. Mirrors the Apple pass fields. */
  function objectJson(suffix, snap) {
    const nextLevel = snap.nextXp === null ? null : snap.level + 1;
    const left = snap.nextXp === null ? 0 : Math.max(0, snap.nextXp - snap.xp);
    const modules = [
      { id: 'level', header: 'LEVEL', body: String(snap.level) },
      { id: 'xp', header: 'XP', body: fmt(snap.xp) },
      { id: 'progress', header: 'XP PROGRESS', body: nextLevel ? fmt(snap.xp) + ' / ' + fmt(snap.nextXp) + ' XP. ' + fmt(left) + ' XP TO LEVEL ' + nextLevel + '.' : fmt(snap.xp) + ' XP. TOP LEVEL.' },
      ...(snap.merch ? [{ id: 'discount', header: 'CREW DISCOUNT', body: snap.merch + '% OFF' }] : []),
      { id: 'handle', header: 'CREW HANDLE', body: snap.handle ? '@' + snap.handle : 'SET YOUR CREW HANDLE IN THE RECKLESS APP.' },
      { id: 'earn', header: 'EARN XP', body: 'TICKETS, MERCH, CHECK-INS, CODES AND THE GAME. YOUR PASS UPDATES ITSELF.' },
      { id: 'qr', header: 'MEMBER QR', body: snap.handle ? 'SHOW THIS TO THE RECKLESS TEAM TO PULL UP YOUR CREW PROFILE.' : 'SET A CREW HANDLE IN THE RECKLESS APP TO GET YOUR MEMBER QR.' },
    ];
    const object = {
      id: objectId(suffix),
      classId: classId(),
      state: 'ACTIVE',
      hexBackgroundColor: '#000000',
      logo: { sourceUri: { uri: publicBase() + '/wallet/google/logo.png' }, contentDescription: ls('RECKLESS RAVES') },
      cardTitle: ls('RECKLESS CREW'),
      subheader: ls('CREW RANK'),
      header: ls(snap.rank),
      heroImage: { sourceUri: { uri: heroUrl(snap) }, contentDescription: ls(snap.rank + ', LEVEL ' + snap.level + ', ' + fmt(snap.xp) + ' XP') },
      textModulesData: modules,
      linksModuleData: { uris: [{ id: 'crew', uri: 'https://www.recklessraves.co.uk/crew', description: 'YOUR CREW PAGE' }] },
    };
    if (snap.handle) object.barcode = { type: 'QR_CODE', value: qrText(snap.handle), alternateText: '@' + snap.handle };
    return object;
  }

  /* ---------- Wallet API upserts ---------- */
  let classReady = null;
  /** Insert the class, or update it after a design bump. Once per process (retried after a failure). */
  function ensureClass() {
    if (!classReady) {
      classReady = (async () => {
        const id = encodeURIComponent(classId());
        const got = await api('GET', '/genericClass/' + id);
        if (got.status === 404) {
          const made = await api('POST', '/genericClass', classJson());
          if (made.status !== 200 && made.status !== 409) throw Object.assign(new Error('class insert ' + made.status), { code: 'GOOGLE_WALLET_API', status: made.status });
        } else if (got.status === 200) {
          if (store.classDesign !== GOOGLE_WALLET_DESIGN) {
            const put = await api('PUT', '/genericClass/' + id, classJson());
            if (put.status !== 200) throw Object.assign(new Error('class update ' + put.status), { code: 'GOOGLE_WALLET_API', status: put.status });
          }
        } else {
          throw Object.assign(new Error('class get ' + got.status), { code: 'GOOGLE_WALLET_API', status: got.status });
        }
        if (store.classDesign !== GOOGLE_WALLET_DESIGN) {
          store.classDesign = GOOGLE_WALLET_DESIGN;
          save();
        }
      })().catch((error) => {
        classReady = null;
        throw error;
      });
    }
    return classReady;
  }

  /** Insert the fan's object, or replace it if it exists. Returns the HTTP status of the write. */
  async function upsertObject(suffix, snap) {
    const body = objectJson(suffix, snap);
    const made = await api('POST', '/genericObject', body);
    if (made.status === 200) return 200;
    if (made.status !== 409) return made.status;
    const put = await api('PUT', '/genericObject/' + encodeURIComponent(objectId(suffix)), body);
    return put.status;
  }

  /* ---------- save links ---------- */
  async function mintLink(email) {
    const key = normalizeEmail(email);
    const suffix = suffixFor(key);
    const snap = { ...snapshot(key), gv: GOOGLE_WALLET_DESIGN };
    await ensureClass();
    const status = await upsertObject(suffix, snap);
    if (status !== 200) throw Object.assign(new Error('object upsert ' + status), { code: 'GOOGLE_WALLET_API', status });
    const row = store.passes[suffix];
    if (row) {
      row.snap = snap;
      row.updatedAt = now();
      row.saved = null;
    } else {
      store.passes[suffix] = { email: key, issuedAt: now(), updatedAt: now(), snap, saved: null };
    }
    save();
    const signKey = loadKey();
    const origins = [...new Set([publicBase(), 'https://www.recklessraves.co.uk'])];
    const jwt = signJwt(
      { iss: signKey.client_email, aud: 'google', typ: 'savetowallet', iat: Math.floor(now() / 1000), origins, payload: { genericObjects: [{ id: objectId(suffix), classId: classId() }] } },
      signKey,
    );
    return { url: 'https://pay.google.com/gp/v/save/' + jwt };
  }

  /* ---------- updates ---------- */
  let syncing = Promise.resolve();
  /** Diff every linked pass against the live snapshot and PUT the changed ones. */
  function sync() {
    const run = syncing.then(async () => {
      if (!googleWalletConfigured()) return { changed: 0, updated: 0 };
      let changed = 0;
      let updated = 0;
      let dirty = false;
      for (const [suffix, row] of Object.entries(store.passes)) {
        if (row.saved === false || !openFor(row.email) || !existingAccount(row.email)) continue;
        const snap = { ...snapshot(row.email), gv: GOOGLE_WALLET_DESIGN };
        if (JSON.stringify(snap) === JSON.stringify(row.snap)) continue;
        changed += 1;
        const put = await api('PUT', '/genericObject/' + encodeURIComponent(objectId(suffix)), objectJson(suffix, snap));
        if (put.status === 200) {
          row.snap = snap;
          row.updatedAt = now();
          row.saved = true;
          updated += 1;
          dirty = true;
        } else if (put.status === 404) {
          row.saved = false;
          dirty = true;
        } else {
          console.error('Google Wallet update ' + put.status);
        }
      }
      if (dirty) save();
      if (changed) console.log('Google Wallet sync: ' + changed + ' pass(es) changed, ' + updated + ' updated');
      return { changed, updated };
    });
    syncing = run.catch((error) => {
      console.error('Google Wallet sync', error?.code || (error instanceof Error ? error.message : error));
    });
    return run;
  }

  const hasPasses = () => Object.values(store.passes).some((row) => row.saved !== false);

  /** Account deleted: expire the object at Google (best effort) and drop the row. */
  function forget(email) {
    const suffix = suffixFor(normalizeEmail(email));
    if (!store.passes[suffix]) return;
    delete store.passes[suffix];
    save();
    if (googleWalletConfigured()) {
      void api('PATCH', '/genericObject/' + encodeURIComponent(objectId(suffix)), { state: 'INACTIVE' }).catch(() => {});
    }
  }

  /* ---------- images ---------- */
  const heroCache = new Map();
  async function hero(snap) {
    const key = stripKey(snap);
    if (heroCache.has(key)) return heroCache.get(key);
    const png = (await renderStrips(snap))['strip@3x.png'];
    if (heroCache.size > 500) heroCache.clear();
    heroCache.set(key, png);
    return png;
  }

  /* ---------- routes ---------- */
  function json(res, status, payload) {
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, status, payload);
  }
  function readBody(req, limit = 8 * 1024) {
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
  const errorReply = (res, error) => {
    const code = error?.code;
    console.error('Google Wallet link', code || (error instanceof Error ? error.message : 'error'), error?.status || '');
    if (res.headersSent) return;
    if (code === 'GOOGLE_WALLET_NOT_CONFIGURED') return json(res, 503, { ok: false, error: 'GOOGLE_WALLET_NOT_CONFIGURED' });
    if (code === 'GOOGLE_WALLET_API' || code === 'GOOGLE_WALLET_AUTH') return json(res, 502, { ok: false, error: 'GOOGLE_WALLET_API' });
    return json(res, 500, { ok: false, error: 'SERVER' });
  };

  function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/wallet/google/')) return false;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key' });
      res.end();
      return true;
    }

    if (p === '/wallet/google/status' && req.method === 'GET') {
      const email = readSession(req.headers.authorization);
      const tester = Boolean(email && testEmails().has(email));
      json(res, 200, { ok: true, live: googleWalletLive() || tester, configured: googleWalletConfigured(), ...(tester ? { tester: true } : {}) });
      return true;
    }

    if (p === '/wallet/google/link' && req.method === 'POST') {
      void (async () => {
        const adminKey = req.headers['x-admin-key'];
        let email;
        if (adminKey !== undefined) {
          if (!adminKeyOk(String(adminKey))) return json(res, 401, { ok: false, error: 'ADMIN' });
          const body = await readBody(req);
          email = normalizeEmail(body?.email);
          if (!validEmail(email) || !existingAccount(email)) return json(res, 404, { ok: false, error: 'ACCOUNT' });
        } else {
          email = readSession(req.headers.authorization);
          if (!email || !existingAccount(email)) return json(res, 401, { ok: false, error: 'SESSION' });
        }
        if (!openFor(email)) return json(res, 403, { ok: false, error: 'WALLET_OFF' });
        if (!googleWalletConfigured()) return json(res, 503, { ok: false, error: 'GOOGLE_WALLET_NOT_CONFIGURED' });
        if (adminKey === undefined && (rateLimited('gwallet-link:email:' + email, 20, 10 * 60 * 1000) || rateLimited('gwallet-link:ip:' + clientIp(req), 60, 10 * 60 * 1000))) {
          return json(res, 429, { ok: false, error: 'RATE' });
        }
        return json(res, 200, { ok: true, ...(await mintLink(email)) });
      })().catch((error) => errorReply(res, error));
      return true;
    }

    if (p === '/wallet/google/hero.png' && (req.method === 'GET' || req.method === 'HEAD')) {
      const d = String(url.searchParams.get('d') || '');
      const s = String(url.searchParams.get('s') || '');
      if (!d || d.length > 600 || !sameText(s, mac('gwallet-hero:' + d, 22))) return void res.writeHead(404).end(), true;
      let snap;
      try {
        const v = JSON.parse(Buffer.from(d, 'base64url').toString('utf8'));
        snap = { rank: String(v.r).slice(0, 40), level: Number(v.l) || 0, xp: Number(v.x) || 0, levelXp: Number(v.lx) || 0, nextXp: v.n === null ? null : Number(v.n) || 0, merch: Number(v.m) || 0 };
      } catch {
        return void res.writeHead(404).end(), true;
      }
      void hero(snap)
        .then((png) => {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'public, max-age=31536000, immutable' });
          res.end(req.method === 'HEAD' ? undefined : png);
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(500).end();
        });
      return true;
    }

    if (p === '/wallet/google/logo.png' && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!logoPng) return void res.writeHead(404).end(), true;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': logoPng.length, 'Cache-Control': 'public, max-age=86400' });
      res.end(req.method === 'HEAD' ? undefined : logoPng);
      return true;
    }

    json(res, 404, { ok: false, error: 'NOT_FOUND' });
    return true;
  }

  return { handle, sync, forget, hasPasses, suffixFor, _store: () => store, _objectJson: objectJson, _classJson: classJson };
}
