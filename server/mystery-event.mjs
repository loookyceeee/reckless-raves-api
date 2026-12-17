// Mystery night card: The Temple, Sat 01 May 2027, title "???????????", revealed Mon 28 Dec 2026 14:00 UK.
// Luke, 17 Dec 2026 (via RR WEBSITE OPTIMISER). Served from /api/content only, so the live 1.0.4 app shows it
// without a store release. It is added to the response at request time and never stored in the content cache,
// so the Skiddle sync, event index, reps, chats, social and ticket status never see it.
//
// It drops out by itself once the feed lists a real Temple night on 01.05.2027 (same test as the website's
// client-side card) or once the night is over (end 02.05.2027 04:00 UK, same as the website).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const MYSTERY_ID = 'mystery-temple-2027-05-01';
export const MYSTERY_DAY = '2027-05-01';
export const MYSTERY_START = '2027-05-01T12:00:00+01:00';
export const MYSTERY_END = '2027-05-02T04:00:00+01:00';
export const REVEAL_AT = Date.parse('2026-12-28T14:00:00Z');
export const MYSTERY_POSTER_PATH = `/api/poster/${MYSTERY_ID}.jpg`;

const pad = (n) => (n < 10 ? `0${n}` : String(n));

/** "REVEAL 10D 22H 58M 35S" (same format as the website), then "REVEALING SOON" from 28 Dec 2026 14:00 UK. */
export function revealText(now = Date.now()) {
  const s = Math.floor((REVEAL_AT - now) / 1000);
  if (s <= 0) return 'REVEALING SOON';
  return `REVEAL ${Math.floor(s / 86400)}D ${pad(Math.floor((s % 86400) / 3600))}H ${pad(Math.floor((s % 3600) / 60))}M ${pad(s % 60)}S`;
}

function londonDay(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch {
    return new Date(t).toISOString().slice(0, 10);
  }
}

export function isMysteryEntry(event) {
  return Boolean(event && (event.mystery === true || event.id === MYSTERY_ID));
}

/** True when the real 1 May 2027 Temple night is in the list (the reveal). Mirrors the website's withMystery(). */
export function mysteryRevealed(events) {
  return (events || []).some((e) => e && !isMysteryEntry(e)
    && londonDay(e.startDate) === MYSTERY_DAY
    && /temple/i.test(`${e.title || ''} ${e.subtitle || ''} ${e.venue || ''}`));
}

export function mysteryVisible(events, now = Date.now()) {
  if (/^(0|off|false|no)$/i.test(String(process.env.MYSTERY_EVENT || '').trim())) return false;
  if ((Date.parse(MYSTERY_END) || 0) < now) return false;
  return !mysteryRevealed(events);
}

export function mysteryEntry(now = Date.now(), image = null) {
  const reveal = revealText(now);
  return {
    id: MYSTERY_ID,
    mystery: true,
    startDate: MYSTERY_START,
    endDate: MYSTERY_END,
    dateBadge: '01.05',
    weekday: 'Saturday',
    title: '???????????',
    // The live app prints subtitle on the event page and calendar cards; the grid only shows the poster.
    subtitle: reveal,
    venue: 'The Temple',
    city: 'Belfast',
    lineup: [],
    ticketsUrl: '',
    ticketsUrlFull: '',
    image,
    revealAt: new Date(REVEAL_AT).toISOString(),
    revealText: reveal,
  };
}

/** Events for /api/content with the mystery card merged in date order (when it should show). */
export function withMysteryEvent(events, now = Date.now(), imageFor = null) {
  const list = (events || []).filter((e) => !isMysteryEntry(e));
  if (!mysteryVisible(list, now)) return list;
  const image = typeof imageFor === 'function' ? imageFor(now) : null;
  list.push(mysteryEntry(now, image));
  return list.sort((a, b) => (Date.parse(a.startDate) || 0) - (Date.parse(b.startDate) || 0));
}

// ---- Poster (3:4, same layout as the website's mystery poster) ----
const FONT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fonts');
const FONT_DISPLAY = path.join(FONT_DIR, 'Unbounded-Black.ttf');
const FONT_MONO = path.join(FONT_DIR, 'LiberationMono-Regular.ttf');
const FONT_MONO_BOLD = path.join(FONT_DIR, 'LiberationMono-Bold.ttf');
const posterCache = new Map(); // reveal text -> Promise<Buffer>

const escapeMarkup = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function textImage(sharp, str, fontfile, px, color, spacingEm = 0) {
  const ls = Math.round(spacingEm * px * 1024);
  const markup = `<span foreground="${color}" letter_spacing="${ls}">${escapeMarkup(str)}</span>`;
  return sharp({ text: { text: markup, fontfile, rgba: true, dpi: 72, font: `sans ${px}px` } }).png().toBuffer({ resolveWithObject: true });
}

export async function renderMysteryPoster(reveal) {
  const sharp = require('sharp');
  const W = 1080;
  const H = 1440;
  const layers = [];
  const centre = (img, cx, cy) => layers.push({ input: img.data, left: Math.round(cx - img.info.width / 2), top: Math.round(cy - img.info.height / 2) });
  centre(await textImage(sharp, 'THE TEMPLE · BELFAST', FONT_MONO, 30, '#ffffffb3', 0.16), W / 2, 120);
  centre(await textImage(sharp, '???????????', FONT_DISPLAY, 112, '#ffffff', 0.04), W / 2, 720);
  centre(await textImage(sharp, 'SAT 01 MAY 2027', FONT_MONO, 30, '#ffffffb3', 0.14), W / 2, 1240);
  const label = await textImage(sharp, reveal, FONT_MONO_BOLD, 30, '#000000', 0.06);
  const bw = label.info.width + 44;
  const bh = label.info.height + 30;
  const box = await sharp({ create: { width: bw, height: bh, channels: 3, background: '#ffffff' } }).png().toBuffer();
  layers.push({ input: box, left: Math.round(W / 2 - bw / 2), top: Math.round(1300 - bh / 2) });
  centre(label, W / 2, 1300);
  layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect x="1" y="1" width="${W - 2}" height="${H - 2}" fill="none" stroke="#ffffff" stroke-opacity="0.25" stroke-width="2"/></svg>`), left: 0, top: 0 });
  return sharp({ create: { width: W, height: H, channels: 3, background: '#000000' } }).composite(layers).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}

function cachedPoster(reveal) {
  if (!posterCache.has(reveal)) {
    if (posterCache.size > 8) posterCache.delete(posterCache.keys().next().value);
    const p = renderMysteryPoster(reveal).catch((error) => {
      posterCache.delete(reveal);
      throw error;
    });
    posterCache.set(reveal, p);
  }
  return posterCache.get(reveal);
}

let posterBroken = false;
/** Image path for the entry, with the countdown baked in; null if poster rendering failed (app shows its text tile). */
export function mysteryImagePath(now = Date.now()) {
  if (posterBroken) return null;
  return `${MYSTERY_POSTER_PATH}?r=${encodeURIComponent(revealText(now))}`;
}

const POSTER_WIDTHS = new Set([360, 540, 720]);

/** GET /api/poster/mystery-temple-2027-05-01.jpg?r=<reveal text>&w=360|540|720 */
export async function handleMysteryPoster(req, res, url) {
  const send = (status, body, type = 'text/plain') => {
    res.writeHead(status, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
  try {
    const asked = String(url.searchParams.get('r') || '');
    const reveal = /^(REVEAL \d{1,4}D \d{2}H \d{2}M \d{2}S|REVEALING SOON)$/.test(asked) ? asked : revealText();
    let buf = await cachedPoster(reveal);
    posterBroken = false;
    const width = Number(url.searchParams.get('w') || 0);
    if (POSTER_WIDTHS.has(width)) buf = await require('sharp')(buf).resize({ width, withoutEnlargement: true }).jpeg({ quality: 82, mozjpeg: true }).toBuffer();
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': buf.length,
      'Access-Control-Allow-Origin': '*',
      // Each countdown value is its own URL (?r=...), so it can be cached hard.
      'Cache-Control': asked ? 'public, max-age=86400' : 'public, max-age=60',
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  } catch (error) {
    posterBroken = true;
    console.error('Mystery poster failed', error instanceof Error ? error.message : error);
    send(404, 'Not found');
  }
}
