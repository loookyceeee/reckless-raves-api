// RECKLESS crew XP expansion, phase 1 (plan approved by Luke, 30 Nov 2026):
//   ENTER CODE  `rcx` codes minted by RECKLESS CREW LOYALTY (newsletter, aftermovie, story, Easter egg, WhatsApp)
//   STICKERS    QR stickers, https://go.recklessraves.co.uk/crew/s/<stickerId> (canonical; go. is a Render custom
//               domain on this API). Fallback: https://recklessraves.co.uk/crew/s/<id> via a Squarespace URL mapping.
//
// Rules (plan "Caps against farming"):
//   - Each `rcx` code and each sticker id grants once per email.
//   - Challenge cap: 80 XP per ISO week and 2,000 XP per calendar year, both on the Europe/London
//     civil date. LEGENDARY stickers (80) may overflow the weekly cap; they still count to both totals.
//   - A grant that would break a cap is refused (CAP_WEEK / CAP_YEAR) and is NOT logged, so the
//     code or sticker stays redeemable next week / next year (same as over-cap game posters).
//   - Newsletter and WhatsApp codes: one per ISO week per email (plan: "1 code per week").
//   - Story codes expire 24 h after they start unless the list says otherwise.
//
// XP follows the RECKLESS WORLD / social pattern: counted rows go to an append-only log
// (DATA_DIR/xp-codes-events.jsonl, exported with GET /api/xp/export + X-Admin-Key) and
// RECKLESS CREW LOYALTY adds them to the XP Sheet. Nothing here writes the XP ledger directly.
//
// XP_CODES_LIVE (default off) gates every fan endpoint. While off only XP_CODES_TEST_EMAILS can
// redeem, and their rows are test:true. Code and sticker lists load with X-Admin-Key (OAUTH_ADMIN_KEY).
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { isoWeekKey, londonDateKey } from './game-events.mjs';

export const xpCodeRules = {
  weeklyCapXp: 80,
  yearlyCapXp: 2000,
  maxCodeXp: 80,
  // Plan XP per code kind. A list row may omit xp and get this value.
  codeKinds: {
    newsletter: { xp: 20, oncePerWeek: true },
    aftermovie: { xp: 40 },
    story: { xp: 20, defaultTtlMs: 24 * 60 * 60 * 1000 },
    egg: { xp: 30 },
    whatsapp: { xp: 40, oncePerWeek: true },
    other: { xp: null },
  },
  // Plan XP per sticker tier. Sticker lists give the tier, never the XP.
  stickerTiers: {
    COMMON: { xp: 20 },
    RARE: { xp: 40 },
    LEGENDARY: { xp: 80, overflowWeek: true },
    EVENT: { xp: 40 },
    COLLAB: { xp: 40 },
  },
  rate: {
    windowMs: 10 * 60 * 1000,
    emailMax: 20,
    ipMax: 60,
    // Wrong codes: 8 per email per 15 minutes, then RATE until the window passes.
    badWindowMs: 15 * 60 * 1000,
    badMax: 8,
  },
  listMax: 5000,
};

export const CODE_RE = /^RCX[A-Z0-9]{3,29}$/;
/** Canonical host for printed sticker QRs (Render custom domain on this service). */
export const STICKER_LINK_BASE = 'https://go.recklessraves.co.uk';
export const stickerUrl = (id) => `${STICKER_LINK_BASE}/crew/s/${id}`;
export const STICKER_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

/** Normalises what a fan typed: upper case, spaces and dashes removed. */
export function normalizeCode(raw) {
  return String(raw ?? '').toUpperCase().replace(/[\s-]+/g, '').slice(0, 40);
}
export function normalizeStickerId(raw) {
  return String(raw ?? '').trim().toLowerCase().slice(0, 64);
}
/**
 * Parses a scanned sticker link: https://<host>/crew/s/<stickerId> or recklessraves://crew/s/<stickerId>.
 * Returns the sticker id or null.
 */
export function parseStickerLink(text) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 300) return null;
  let pathPart;
  const scheme = raw.match(/^recklessraves:\/\/(.*)$/i);
  if (scheme) pathPart = `/${scheme[1].replace(/^\/+/, '')}`;
  else {
    const web = raw.match(/^https?:\/\/[^/?#\s]+(\/[^?#\s]*)?/i);
    if (!web) return null;
    pathPart = web[1] || '/';
  }
  const match = pathPart.split(/[?#]/)[0].match(/^\/crew\/s\/([A-Za-z0-9_-]{2,48})\/?$/);
  if (!match) return null;
  const id = normalizeStickerId(match[1]);
  return STICKER_RE.test(id) ? id : null;
}

let clock = () => Date.now();
/** Test hook (same process): fake the clock for week / year rollovers. */
export function setXpCodesClock(fn) {
  clock = typeof fn === 'function' ? fn : () => Date.now();
}

export const xpCodesLive = () => /^(1|true|yes|on)$/i.test(String(process.env.XP_CODES_LIVE || '').trim());
function testEmails() {
  return new Set(
    String(process.env.XP_CODES_TEST_EMAILS || '')
      .split(/[\s,]+/)
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.includes('@')),
  );
}
export function xpCodesOpenFor(email) {
  if (xpCodesLive()) return true;
  return Boolean(email) && testEmails().has(String(email).toLowerCase());
}

const emailHash = (email) => createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex').slice(0, 12);
const londonYear = (ms) => londonDateKey(ms).slice(0, 4);
const isoOrNull = (value) => {
  if (value == null || value === '') return null;
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
};
const cleanLabel = (value) => String(value ?? '').replace(/[\u0000-\u001F\u007F<>]/g, '').replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 60);

/**
 * deps: { dataDir, readSession, normalizeEmail, rateLimited, clientIp, adminKeyOk, sendJson, now? }
 */
export function createXpCodes(deps) {
  const { dataDir, readSession, normalizeEmail, rateLimited, clientIp, adminKeyOk, sendJson } = deps;
  const now = () => (typeof deps.now === 'function' ? deps.now() : clock());
  const listPath = path.join(dataDir, 'xp-codes.json');
  const eventsPath = path.join(dataDir, 'xp-codes-events.jsonl');

  /* lists: { codes: { RCX...: { xp, kind, label, startsAt, expiresAt, disabled, addedAt } },
   *          stickers: { id: { tier, label, set, eventId, startsAt, endsAt, disabled, addedAt } } } */
  let lists = { codes: {}, stickers: {} };
  let lines = [];
  let counted = new Set();
  const badHits = new Map();
  const emailHits = new Map();

  function load() {
    try {
      const raw = JSON.parse(readFileSync(listPath, 'utf8'));
      if (raw && typeof raw === 'object') lists = { codes: raw.codes || {}, stickers: raw.stickers || {} };
    } catch {
      // first run
    }
    lines = [];
    counted = new Set();
    try {
      for (const line of readFileSync(eventsPath, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const row = JSON.parse(line);
          lines.push({ line, row });
          if (row.counted) counted.add(`${row.test ? 't' : 'l'}:${row.id}`);
        } catch {
          // skip unreadable line
        }
      }
    } catch {
      // no log yet
    }
  }
  function saveLists() {
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${listPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(lists));
    renameSync(tmp, listPath);
  }
  load();

  /* ---------- caps ---------- */

  function totals(email, test, atMs) {
    const week = isoWeekKey(atMs);
    const year = londonYear(atMs);
    let weekXp = 0;
    let yearXp = 0;
    const weeklyKinds = new Set();
    for (const { row } of lines) {
      if (!row.counted || row.email !== email || Boolean(row.test) !== test) continue;
      if (row.year === year) yearXp += row.xp;
      if (row.week === week) {
        weekXp += row.xp;
        if (row.kind) weeklyKinds.add(row.kind);
      }
    }
    return { week, year, weekXp, yearXp, weeklyKinds };
  }
  function capView(t) {
    return {
      week: { key: t.week, used: t.weekXp, cap: xpCodeRules.weeklyCapXp, left: Math.max(0, xpCodeRules.weeklyCapXp - t.weekXp) },
      year: { key: t.year, used: t.yearXp, cap: xpCodeRules.yearlyCapXp, left: Math.max(0, xpCodeRules.yearlyCapXp - t.yearXp) },
    };
  }

  /** Shared grant path. Returns { status, body }. Writes a log row only when XP is granted. */
  function grant(email, { id, type, ref, xp, kind, tier, label, overflowWeek, oncePerWeek }) {
    const atMs = now();
    const test = !xpCodesLive();
    if (counted.has(`${test ? 't' : 'l'}:${id}`)) return { status: 409, body: { ok: false, error: 'USED' } };
    const t = totals(email, test, atMs);
    if (oncePerWeek && t.weeklyKinds.has(kind)) return { status: 409, body: { ok: false, error: 'WEEKLY_SLOT_USED', ...capView(t) } };
    if (t.yearXp + xp > xpCodeRules.yearlyCapXp) return { status: 409, body: { ok: false, error: 'CAP_YEAR', ...capView(t) } };
    if (!overflowWeek && t.weekXp + xp > xpCodeRules.weeklyCapXp) return { status: 409, body: { ok: false, error: 'CAP_WEEK', ...capView(t) } };
    const row = { id, type, email, ref, kind: kind || null, tier: tier || null, xp, at: new Date(atMs).toISOString(), week: t.week, year: t.year, counted: true, test };
    const line = JSON.stringify(row);
    mkdirSync(dataDir, { recursive: true });
    appendFileSync(eventsPath, `${line}\n`);
    lines.push({ line, row });
    counted.add(`${test ? 't' : 'l'}:${id}`);
    t.weekXp += xp;
    t.yearXp += xp;
    return { status: 200, body: { ok: true, type, xp, kind: kind || null, tier: tier || null, label: label || null, test, ...capView(t) } };
  }

  function activeError(startsAt, endsAt, atMs) {
    if (startsAt && atMs < Date.parse(startsAt)) return 'NOT_ACTIVE';
    if (endsAt && atMs >= Date.parse(endsAt)) return 'EXPIRED';
    return null;
  }

  function redeemCode(email, raw) {
    const code = normalizeCode(raw);
    if (!code) return { status: 400, body: { ok: false, error: 'EMPTY' } };
    const entry = CODE_RE.test(code) ? lists.codes[code] : null;
    if (!entry || entry.disabled) return { status: 404, body: { ok: false, error: 'INVALID' }, bad: true };
    const inactive = activeError(entry.startsAt, entry.expiresAt, now());
    if (inactive) return { status: 409, body: { ok: false, error: inactive } };
    const kind = xpCodeRules.codeKinds[entry.kind] ? entry.kind : 'other';
    return grant(email, {
      id: `xc:${code}:${emailHash(email)}`,
      type: 'code_redeem',
      ref: code,
      xp: entry.xp,
      kind,
      label: entry.label,
      oncePerWeek: Boolean(xpCodeRules.codeKinds[kind].oncePerWeek),
    });
  }

  function redeemSticker(email, raw) {
    const stickerId = normalizeStickerId(raw);
    if (!stickerId) return { status: 400, body: { ok: false, error: 'EMPTY' } };
    const entry = STICKER_RE.test(stickerId) ? lists.stickers[stickerId] : null;
    if (!entry || entry.disabled) return { status: 404, body: { ok: false, error: 'INVALID' }, bad: true };
    const inactive = activeError(entry.startsAt, entry.endsAt, now());
    if (inactive) return { status: 409, body: { ok: false, error: inactive } };
    const tier = xpCodeRules.stickerTiers[entry.tier];
    if (!tier) return { status: 404, body: { ok: false, error: 'INVALID' } };
    return grant(email, {
      id: `xs:${stickerId}:${emailHash(email)}`,
      type: 'sticker_scan',
      ref: stickerId,
      xp: tier.xp,
      tier: entry.tier,
      label: entry.label,
      overflowWeek: Boolean(tier.overflowWeek),
    });
  }

  /* ---------- admin list loading ---------- */

  function loadCodes(body) {
    const rows = Array.isArray(body?.codes) ? body.codes : null;
    if (!rows || rows.length > xpCodeRules.listMax) return { status: 400, body: { ok: false, error: 'CODES' } };
    const errors = [];
    const next = body.replace === true ? {} : { ...lists.codes };
    let added = 0;
    let updated = 0;
    rows.forEach((row, index) => {
      const code = normalizeCode(row?.code);
      const kind = String(row?.kind || 'other').trim().toLowerCase();
      if (!CODE_RE.test(code)) return errors.push({ index, error: 'CODE_FORMAT' });
      if (!xpCodeRules.codeKinds[kind]) return errors.push({ index, code, error: 'KIND' });
      const xp = row?.xp == null ? xpCodeRules.codeKinds[kind].xp : Number(row.xp);
      if (!Number.isInteger(xp) || xp < 1 || xp > xpCodeRules.maxCodeXp) return errors.push({ index, code, error: 'XP' });
      const startsAt = isoOrNull(row?.startsAt);
      let expiresAt = isoOrNull(row?.expiresAt);
      if (startsAt === undefined || expiresAt === undefined) return errors.push({ index, code, error: 'DATE' });
      const ttl = xpCodeRules.codeKinds[kind].defaultTtlMs;
      const addedAt = next[code]?.addedAt || new Date(now()).toISOString();
      if (!expiresAt && ttl) expiresAt = new Date(Date.parse(startsAt || addedAt) + ttl).toISOString();
      if (next[code]) updated += 1;
      else added += 1;
      next[code] = { xp, kind, label: cleanLabel(row?.label), startsAt, expiresAt, disabled: row?.disabled === true, addedAt };
      return null;
    });
    if (errors.length) return { status: 400, body: { ok: false, error: 'ROWS', errors: errors.slice(0, 50) } };
    lists.codes = next;
    saveLists();
    return { status: 200, body: { ok: true, added, updated, total: Object.keys(next).length } };
  }

  function loadStickers(body) {
    const rows = Array.isArray(body?.stickers) ? body.stickers : null;
    if (!rows || rows.length > xpCodeRules.listMax) return { status: 400, body: { ok: false, error: 'STICKERS' } };
    const errors = [];
    const next = body.replace === true ? {} : { ...lists.stickers };
    let added = 0;
    let updated = 0;
    rows.forEach((row, index) => {
      const id = normalizeStickerId(row?.id ?? row?.stickerId);
      const tier = String(row?.tier || '').trim().toUpperCase();
      if (!STICKER_RE.test(id)) return errors.push({ index, error: 'ID_FORMAT' });
      if (!xpCodeRules.stickerTiers[tier]) return errors.push({ index, id, error: 'TIER' });
      if (row?.xp != null && Number(row.xp) !== xpCodeRules.stickerTiers[tier].xp) return errors.push({ index, id, error: 'XP_NOT_TIER' });
      const startsAt = isoOrNull(row?.startsAt);
      const endsAt = isoOrNull(row?.endsAt);
      if (startsAt === undefined || endsAt === undefined) return errors.push({ index, id, error: 'DATE' });
      if (next[id]) updated += 1;
      else added += 1;
      next[id] = {
        tier,
        label: cleanLabel(row?.label),
        set: row?.set ? String(row.set).trim().slice(0, 40) : null,
        eventId: row?.eventId ? String(row.eventId).trim().toLowerCase().slice(0, 64) : null,
        startsAt,
        endsAt,
        disabled: row?.disabled === true,
        addedAt: next[id]?.addedAt || new Date(now()).toISOString(),
      };
      return null;
    });
    if (errors.length) return { status: 400, body: { ok: false, error: 'ROWS', errors: errors.slice(0, 50) } };
    lists.stickers = next;
    saveLists();
    return { status: 200, body: { ok: true, added, updated, total: Object.keys(next).length } };
  }

  /** Admin summary: counts only, never emails. Codes are listed so Loyalty can reconcile. */
  function summary() {
    const uses = {};
    for (const { row } of lines) if (row.counted && !row.test) uses[row.ref] = (uses[row.ref] || 0) + 1;
    return {
      ok: true,
      live: xpCodesLive(),
      rules: { weeklyCapXp: xpCodeRules.weeklyCapXp, yearlyCapXp: xpCodeRules.yearlyCapXp, week: 'ISO week, Europe/London', year: 'calendar year, Europe/London' },
      codes: Object.entries(lists.codes).map(([code, entry]) => ({ code, ...entry, redeemed: uses[code] || 0 })),
      stickers: Object.entries(lists.stickers).map(([id, entry]) => ({ id, ...entry, xp: xpCodeRules.stickerTiers[entry.tier]?.xp ?? null, url: stickerUrl(id), redeemed: uses[id] || 0 })),
    };
  }

  /* ---------- HTTP ---------- */

  function reply(res, status, payload) {
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, status, payload);
  }
  function readJsonBody(req, limit = 8 * 1024) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let over = false;
      req.on('data', (chunk) => {
        if (over) return;
        size += chunk.length;
        if (size > limit) {
          over = true;
          chunks.length = 0;
        } else chunks.push(chunk);
      });
      req.on('end', () => {
        if (over) return resolve(null);
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text) return resolve({});
        try {
          const body = JSON.parse(text);
          resolve(body && typeof body === 'object' && !Array.isArray(body) ? body : null);
        } catch {
          resolve(null);
        }
      });
      req.on('error', () => resolve(null));
    });
  }
  function badLimited(email) {
    const at = now();
    const hits = (badHits.get(email) || []).filter((t) => at - t < xpCodeRules.rate.badWindowMs);
    badHits.set(email, hits);
    return hits.length >= xpCodeRules.rate.badMax ? Math.ceil((xpCodeRules.rate.badWindowMs - (at - hits[0])) / 1000) : 0;
  }
  // Attempts per email (clock-aware, so the check script can fake time).
  function emailLimited(email) {
    const at = now();
    const hits = (emailHits.get(email) || []).filter((t) => at - t < xpCodeRules.rate.windowMs);
    if (hits.length >= xpCodeRules.rate.emailMax) {
      emailHits.set(email, hits);
      return Math.max(1, Math.ceil((xpCodeRules.rate.windowMs - (at - hits[0])) / 1000));
    }
    hits.push(at);
    emailHits.set(email, hits);
    return 0;
  }
  function noteBad(email) {
    const hits = badHits.get(email) || [];
    hits.push(now());
    badHits.set(email, hits);
  }

  async function api(req, res, url) {
    const p = url.pathname;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key',
        'Access-Control-Max-Age': '86400',
      });
      res.end();
      return;
    }
    if (rateLimited(`xp:ip:${clientIp(req)}`, xpCodeRules.rate.ipMax, xpCodeRules.rate.windowMs)) {
      req.resume();
      return reply(res, 429, { ok: false, error: 'RATE' });
    }

    // Admin (X-Admin-Key = OAUTH_ADMIN_KEY). Lists load as JSON; emails never leave except in the export.
    if (p === '/api/xp/export' || p.startsWith('/api/xp/admin/')) {
      if (!adminKeyOk(String(req.headers['x-admin-key'] || ''))) {
        req.resume();
        return reply(res, 403, { ok: false, error: 'ADMIN' });
      }
      if (p === '/api/xp/export' && req.method === 'GET') {
        const since = url.searchParams.get('since');
        const sinceMs = since ? Date.parse(since) : 0;
        if (since && Number.isNaN(sinceMs)) return reply(res, 400, { ok: false, error: 'SINCE' });
        const out = lines.filter(({ row }) => Date.parse(row.at) >= sinceMs).map(({ line }) => line);
        const body = out.length ? `${out.join('\n')}\n` : '';
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
        res.end(body);
        return;
      }
      if (p === '/api/xp/admin/lists' && req.method === 'GET') return reply(res, 200, summary());
      if ((p === '/api/xp/admin/codes' || p === '/api/xp/admin/stickers') && req.method === 'POST') {
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        if (!body) return reply(res, 400, { ok: false, error: 'BODY' });
        const result = p.endsWith('/codes') ? loadCodes(body) : loadStickers(body);
        return reply(res, result.status, result.body);
      }
      req.resume();
      return reply(res, 405, { ok: false, error: 'METHOD' });
    }

    const email = req.headers.authorization ? readSession(req.headers.authorization) : null;
    if (!email) {
      req.resume();
      return reply(res, 401, { ok: false, error: 'SESSION' });
    }
    if (p === '/api/xp/status' && req.method === 'GET') {
      const open = xpCodesOpenFor(email);
      if (!open) return reply(res, 200, { ok: true, live: false });
      return reply(res, 200, { ok: true, live: true, tester: !xpCodesLive(), ...capView(totals(email, !xpCodesLive(), now())) });
    }
    if ((p === '/api/xp/redeem' || p === '/api/xp/sticker') && req.method === 'POST') {
      if (!xpCodesOpenFor(email)) {
        req.resume();
        return reply(res, 403, { ok: false, error: 'XP_CODES_OFF' });
      }
      const busy = emailLimited(email);
      if (busy) {
        req.resume();
        return reply(res, 429, { ok: false, error: 'RATE', retryAfterSeconds: busy });
      }
      const wait = badLimited(email);
      if (wait) {
        req.resume();
        return reply(res, 429, { ok: false, error: 'RATE', retryAfterSeconds: wait });
      }
      const body = await readJsonBody(req);
      if (!body) return reply(res, 400, { ok: false, error: 'BODY' });
      const result = p === '/api/xp/redeem' ? redeemCode(email, body.code) : redeemSticker(email, body.stickerId);
      if (result.bad) noteBad(email);
      return reply(res, result.status, result.body);
    }
    req.resume();
    const known = ['/api/xp/status', '/api/xp/redeem', '/api/xp/sticker'].includes(p);
    return reply(res, known ? 405 : 404, { ok: false, error: known ? 'METHOD' : 'NOT_FOUND' });
  }

  /* ---------- public sticker link page: GET /crew/s/<stickerId> ---------- */

  const APP_STORE_URL = 'https://apps.apple.com/app/id6834422153';
  const PLAY_URL = 'https://play.google.com/store/apps/details?id=com.recklessraves.app';
  const escHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

  function stickerPage(req, res, url) {
    req.resume();
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method not allowed');
      return;
    }
    const stickerId = parseStickerLink(`https://x${url.pathname}`);
    const entry = stickerId ? lists.stickers[stickerId] : null;
    const known = Boolean(entry && !entry.disabled);
    const tier = known ? entry.tier : null;
    const xp = tier ? xpCodeRules.stickerTiers[tier].xp : 0;
    const deep = stickerId ? `recklessraves://crew/s/${stickerId}` : 'recklessraves://crew';
    const web = stickerId ? `https://recklessraves.co.uk/crew?sticker=${encodeURIComponent(stickerId)}` : 'https://recklessraves.co.uk/crew';
    const android = stickerId
      ? `intent://crew/s/${stickerId}#Intent;scheme=recklessraves;package=com.recklessraves.app;S.browser_fallback_url=${encodeURIComponent(PLAY_URL)};end`
      : null;
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><meta name="theme-color" content="#000000"><meta name="apple-itunes-app" content="app-id=6834422153, app-argument=${escHtml(deep)}">${stickerId ? `<link rel="canonical" href="${escHtml(stickerUrl(stickerId))}">` : ''}<title>STICKER · RECKLESS RAVES</title>
<style>@font-face{font-family:Unbounded;font-weight:900;src:url(/admin/fonts/Unbounded_900Black.woff) format("woff")}@font-face{font-family:"DM Sans";font-weight:400;src:url(/admin/fonts/DMSans_400Regular.woff) format("woff")}@font-face{font-family:"DM Sans";font-weight:600;src:url(/admin/fonts/DMSans_600SemiBold.woff) format("woff")}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#000;color:#fff;font-family:"DM Sans",-apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;text-align:center;padding:48px 20px;text-transform:uppercase;letter-spacing:.08em}
h1{font-family:Unbounded,"Arial Black",sans-serif;font-weight:900;font-size:26px;line-height:1.15;letter-spacing:-.01em;margin:0 0 8px}.tier{display:inline-block;border:1px solid #fff;padding:6px 12px;font-weight:600;font-size:13px;margin-bottom:16px}.rule{width:40px;height:2px;background:#fff;margin:16px auto}
p{color:#aaa;font-size:14px;line-height:1.5;margin:12px auto;max-width:340px}a.btn{display:block;max-width:360px;margin:12px auto;padding:16px;border:1px solid #fff;color:#fff;text-decoration:none;font-weight:600;font-size:15px}a.btn.on{background:#fff;color:#000}.small{font-size:11px;color:#777}</style></head>
<body><div class="tier">${known ? `${escHtml(tier)} STICKER` : 'RECKLESS STICKER'}</div><h1>FIND US. SCAN US.<br>GET RECKLESS.</h1><div class="rule"></div>
<p>${known ? `OPEN IN THE RECKLESS APP AND SIGN IN FOR +${xp} XP` : stickerId ? 'THIS STICKER IS NOT LIVE YET' : 'THIS STICKER LINK IS NOT VALID'}</p>
<a class="btn on" href="${escHtml(deep)}">[ OPEN IN THE APP ]</a>
${android ? `<a class="btn" href="${escHtml(android)}">[ OPEN ON ANDROID ]</a>` : ''}
<a class="btn" href="${escHtml(web)}">[ CLAIM ON THE WEBSITE ]</a>
<p>NO APP YET? GET RECKLESS RAVES, SIGN IN, THEN SCAN AGAIN.</p>
<a class="btn" href="${APP_STORE_URL}">[ APP STORE ]</a><a class="btn" href="${PLAY_URL}">[ GOOGLE PLAY ]</a>
<p class="small">ONE CLAIM PER STICKER PER CREW EMAIL.</p></body></html>`;
    res.writeHead(known ? 200 : 404, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(req.method === 'HEAD' ? '' : html),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(req.method === 'HEAD' ? undefined : html);
  }

  /** Returns true when the request was handled (/api/xp/* or /crew/s/*). */
  function handle(req, res, url) {
    if (url.pathname.startsWith('/crew/s/')) {
      stickerPage(req, res, url);
      return true;
    }
    if (!url.pathname.startsWith('/api/xp/')) return false;
    api(req, res, url).catch((error) => {
      console.error('xp codes request failed', error instanceof Error ? error.message : error);
      if (!res.headersSent) reply(res, 500, { ok: false, error: 'SERVER' });
    });
    return true;
  }

  /**
   * Account delete: blank the email on this fan's rows. The row ids keep the email hash, so a
   * re-made account still gets USED for codes and stickers it already claimed.
   */
  function forget(rawEmail) {
    const email = normalizeEmail(rawEmail);
    if (!email || !lines.some(({ row }) => row.email === email)) return;
    lines = lines.map(({ row, line }) => {
      if (row.email !== email) return { row, line };
      const next = { ...row, email: null, erased: true };
      return { row: next, line: JSON.stringify(next) };
    });
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${eventsPath}.tmp`;
    writeFileSync(tmp, lines.length ? `${lines.map(({ line }) => line).join('\n')}\n` : '');
    renameSync(tmp, eventsPath);
  }

  return { handle, reload: load, forget };
}
