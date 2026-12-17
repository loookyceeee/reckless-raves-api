// Per-event ticket availability for the website's SELLING FAST / SOLD OUT badges.
// Adds events[].ticketStatus to GET /api/content: 'onsale' | 'sellingfast' | 'soldout'.
//
// Source: Skiddle's public ticket box feed, the same JSON the "Buy Tickets" box on
// each Skiddle event page loads (no login, no API key):
//   GET https://api.skiddle.com/v3/ticketbox?liId=<skiddle event id>&pub_key=4df8h
// It lists every ticket type with canBuy, showTicket, soldOutMessage
// ("SOLD OUT" | "Not on sale" | ""). The event page's schema.org offers are NOT used:
// they mark tiers that are not released yet ("Not on sale") as InStock.
//
// Rules (never invent scarcity):
//   soldout     - every ticket type is sold out (soldOutMessage "SOLD OUT", or nothing
//                 left and not merely unreleased), and no type can be bought.
//   sellingfast - a real signal only: the final tier is on sale (the dearest listed
//                 ticket type of the event can be bought), or Skiddle's own
//                 low-availability flag (search API hotSeller, passed in by content.mjs).
//   onsale      - otherwise.
//   omitted     - no fresh ticket box data (fetch failed / unrecognised shape).
// Manual override per event wins over all of the above:
//   env TICKET_STATUS_OVERRIDES = JSON {"<app id or skiddle id>": "onsale|sellingfast|soldout|auto|hide"}
//   admin: GET/POST /admin/api/ticket-status (stored in DATA_DIR/ticket-status-overrides.json)
//   "auto" = no override, "hide" = leave ticketStatus out.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const STATUSES = ['onsale', 'sellingfast', 'soldout'];
const OVERRIDE_VALUES = [...STATUSES, 'auto', 'hide'];
const TICKETBOX_PUB_KEY = '4df8h'; // public key embedded in Skiddle's own ticket box script
const REFRESH_MS = 15 * 60 * 1000;
const MAX_AGE_MS = 60 * 60 * 1000; // older cached data is not used
const FETCH_TIMEOUT_MS = 15000;

let dataDir = '';
let timer = null;
const cache = new Map(); // skiddleId -> { at, status, tiers, source }
let adminOverrides = {}; // key -> value
let refreshing = null;
let listEvents = () => [];
let hotSellerLookup = () => undefined;

function overridesPath() { return path.join(dataDir, 'ticket-status-overrides.json'); }
function cachePath() { return path.join(dataDir, 'ticket-status-cache.json'); }

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

function envOverrides() {
  const raw = (process.env.TICKET_STATUS_OVERRIDES || '').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      const val = String(v || '').trim().toLowerCase();
      if (OVERRIDE_VALUES.includes(val)) out[String(k).trim()] = val;
    }
    return out;
  } catch {
    console.error('TICKET_STATUS_OVERRIDES is not valid JSON; ignored');
    return {};
  }
}

/** Override for an event: admin file first, then env. Keys may be the app id or the Skiddle id. */
export function overrideFor(event) {
  const keys = [event?.id, event?.skiddleId].filter(Boolean).map(String);
  const env = envOverrides();
  for (const source of [adminOverrides, env]) {
    for (const k of keys) {
      const v = source[k];
      if (v && v !== 'auto') return { value: v, from: source === adminOverrides ? 'admin' : 'env' };
    }
  }
  return null;
}

const isSoldOutTier = (t) => {
  if (t.canBuy === true) return false;
  const msg = String(t.soldOutMessage || '').trim().toLowerCase();
  if (msg === 'sold out') return true;
  if (msg === 'not on sale' || msg === 'coming soon' || msg === 'not yet on sale') return false;
  // Unknown message: only call it sold out when Skiddle shows nothing left.
  return Number(t.ticketAvail) === 0 && Number(t.ticketRemaining) === 0 && msg !== '';
};

/** Classify one ticket box payload. Returns { status, tiers } or null when unrecognised. */
export function classifyTicketbox(payload, { hotSeller } = {}) {
  const data = payload?.data;
  if (!data || !Array.isArray(data.ticketDisplayGroups)) return null;
  const tiers = [];
  for (const group of data.ticketDisplayGroups) {
    if (group?.displayGroup && group.displayGroup !== 'tickets') continue;
    for (const cat of group?.ticketCategories || []) {
      for (const t of cat?.tickets || []) {
        if (!t || typeof t !== 'object') continue;
        tiers.push({
          name: String(t.ticketName || ''),
          price: Number(t.ticketPrice),
          canBuy: t.canBuy === true,
          showTicket: t.showTicket !== false,
          soldOutMessage: String(t.soldOutMessage || ''),
          soldOut: isSoldOutTier(t),
        });
      }
    }
  }
  if (!tiers.length) return null;
  const summary = tiers.map((t) => ({ name: t.name, price: t.price, canBuy: t.canBuy, soldOut: t.soldOut, soldOutMessage: t.soldOutMessage }));
  if (String(data.cancelled) === '1' || Number(data.cancelled) === 1) return { status: undefined, tiers: summary, reason: 'cancelled' };
  if (tiers.every((t) => t.soldOut)) return { status: 'soldout', tiers: summary, reason: 'every ticket type sold out' };
  const priced = tiers.filter((t) => Number.isFinite(t.price));
  const topPrice = priced.length ? Math.max(...priced.map((t) => t.price)) : null;
  const finalOnSale = topPrice != null && tiers.some((t) => t.canBuy && t.price === topPrice);
  if (finalOnSale) return { status: 'sellingfast', tiers: summary, reason: 'final tier on sale' };
  if (hotSeller === true && tiers.some((t) => t.canBuy)) return { status: 'sellingfast', tiers: summary, reason: 'Skiddle hotSeller flag' };
  return { status: 'onsale', tiers: summary, reason: tiers.some((t) => t.canBuy) ? 'tickets on sale, final tier not yet' : 'nothing buyable but not every type sold out' };
}

async function fetchTicketbox(skiddleId) {
  const url = `https://api.skiddle.com/v3/ticketbox?liId=${encodeURIComponent(skiddleId)}&pub_key=${TICKETBOX_PUB_KEY}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RecklessRavesApp/1.0; +https://www.recklessraves.co.uk)', Accept: 'application/json', Origin: 'https://www.skiddle.com', Referer: 'https://www.skiddle.com/' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`ticketbox ${res.status}`);
  return res.json();
}

export function refreshTicketStatus() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const events = (listEvents() || []).filter((e) => e && e.skiddleId);
    for (const event of events) {
      const sid = String(event.skiddleId);
      try {
        const payload = await fetchTicketbox(sid);
        const result = classifyTicketbox(payload, { hotSeller: hotSellerLookup(sid) });
        if (!result) throw new Error('unrecognised ticketbox payload');
        cache.set(sid, { at: Date.now(), status: result.status, tiers: result.tiers, reason: result.reason, source: 'skiddle-ticketbox' });
      } catch (error) {
        console.error('Ticket status fetch failed', sid, error instanceof Error ? error.message : error);
        const prev = cache.get(sid);
        if (prev) prev.lastError = { at: Date.now(), message: String(error instanceof Error ? error.message : error).slice(0, 120) };
      }
    }
    try {
      writeJsonAtomic(cachePath(), Object.fromEntries(cache));
    } catch { /* cache is an optimisation */ }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

/** ticketStatus to publish for an event, or undefined to leave the field out. */
export function ticketStatusForEvent(event, now = Date.now()) {
  const override = overrideFor(event);
  if (override) return override.value === 'hide' ? undefined : override.value;
  const sid = event?.skiddleId ? String(event.skiddleId) : '';
  const entry = sid ? cache.get(sid) : null;
  if (!entry || now - entry.at > MAX_AGE_MS) return undefined;
  return STATUSES.includes(entry.status) ? entry.status : undefined;
}

/** Copy of an event for /api/content with ticketStatus set (or removed). */
export function withTicketStatus(event) {
  const { ticketStatus: _old, ...rest } = event || {};
  const status = ticketStatusForEvent(event);
  return status ? { ...rest, ticketStatus: status } : rest;
}

export function ticketStatusAdminView() {
  const now = Date.now();
  return {
    refreshMinutes: REFRESH_MS / 60000,
    envOverrides: envOverrides(),
    adminOverrides,
    events: (listEvents() || []).map((event) => {
      const sid = event?.skiddleId ? String(event.skiddleId) : null;
      const entry = sid ? cache.get(sid) : null;
      return {
        id: event.id,
        skiddleId: sid,
        title: event.title,
        published: ticketStatusForEvent(event, now) ?? null,
        override: overrideFor(event),
        automatic: entry ? { status: entry.status ?? null, reason: entry.reason || null, fetchedAt: new Date(entry.at).toISOString(), stale: now - entry.at > MAX_AGE_MS, tiers: entry.tiers, lastError: entry.lastError || null } : null,
      };
    }),
  };
}

/** Set or clear an admin override. status: onsale|sellingfast|soldout|hide|auto (auto clears). */
export function setTicketStatusOverride(key, status) {
  const k = String(key || '').trim();
  const v = String(status || '').trim().toLowerCase();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(k)) return { ok: false, error: 'EVENT' };
  if (!OVERRIDE_VALUES.includes(v)) return { ok: false, error: 'STATUS' };
  // The same event can be keyed by app id or Skiddle id; keep one entry per event.
  const aliases = new Set([k]);
  for (const e of listEvents() || []) {
    if (String(e?.id) === k || String(e?.skiddleId) === k) {
      if (e.id) aliases.add(String(e.id));
      if (e.skiddleId) aliases.add(String(e.skiddleId));
    }
  }
  for (const a of aliases) delete adminOverrides[a];
  if (v !== 'auto') adminOverrides[k] = v;
  writeJsonAtomic(overridesPath(), adminOverrides);
  return { ok: true, adminOverrides };
}

export function initTicketStatus(dir, { events, hotSeller } = {}) {
  dataDir = dir;
  if (typeof events === 'function') listEvents = events;
  if (typeof hotSeller === 'function') hotSellerLookup = hotSeller;
  try {
    const stored = JSON.parse(readFileSync(overridesPath(), 'utf8'));
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) adminOverrides = stored;
  } catch { /* none yet */ }
  try {
    if (existsSync(cachePath())) {
      for (const [sid, entry] of Object.entries(JSON.parse(readFileSync(cachePath(), 'utf8')))) {
        if (entry && typeof entry.at === 'number') cache.set(sid, entry);
      }
    }
  } catch { /* refetch */ }
  if (/^(0|off|false|no)$/i.test(String(process.env.TICKET_STATUS_REFRESH || '').trim())) return;
  // First run shortly after boot so the content refresh has listed the events.
  setTimeout(() => { void refreshTicketStatus(); }, 20 * 1000).unref?.();
  timer = setInterval(() => { void refreshTicketStatus(); }, REFRESH_MS);
  timer.unref?.();
}
