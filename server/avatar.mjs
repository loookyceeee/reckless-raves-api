// Crew avatar art, shared by the app (1.0.1+), the website and RECKLESS WORLD.
// Static RGBA PNG layers per base, drawn lower first, then upper, then head (optional):
//   GET /avatar/manifest.json
//   GET /avatar/<male|female>/<file>.png      540×720 1x fallback
//   GET /avatar/<male|female>/2x/<file>.png   1080×1440 retina (url2x / lower2x / upper2x)
//   GET /avatar/icons/<icon>.png              wardrobe marks, same for both bases
// Clients should prefer url2x (and body.lower2x / body.upper2x) when present.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { pieceExpired } from './crew.mjs';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'avatar');
const BASES = ['male', 'female'];

/**
 * Character art is NOT public until Luke approves it. Until AVATAR_ART_LIVE=1 the manifest only
 * says { live: false, draft: true } and the male/female layer URLs (1x and 2x) return 404. Approved
 * PNGs go in server/avatar/<base>/ (540×720) and server/avatar/<base>/2x/ (1080×1440, same file
 * names as the 1x layers) before the flag is turned on.
 */
export const avatarArtLive = () => /^(1|true|yes|on)$/i.test((process.env.AVATAR_ART_LIVE || '').trim());
const pngs = (sub) => {
  try {
    return readdirSync(path.join(dir, sub)).filter((name) => name.endsWith('.png'));
  } catch {
    return [];
  }
};
let cached = null;

function version() {
  const hash = createHash('sha256');
  const subs = [...BASES, ...BASES.map((base) => `${base}/2x`), 'icons'];
  for (const sub of subs) {
    for (const name of pngs(sub).sort()) {
      hash.update(`${sub}/${name}`);
      hash.update(readFileSync(path.join(dir, sub, name)));
    }
  }
  return hash.digest('hex').slice(0, 12);
}

function hasPng(sub, stem) {
  return existsSync(path.join(dir, sub, `${stem}.png`));
}

export function avatarManifest(origin, wardrobe = []) {
  if (!avatarArtLive() || BASES.some((base) => pngs(base).length === 0)) {
    return { ok: true, live: false, draft: true, message: 'CHARACTER ART IS NOT PUBLISHED YET', size: { width: 540, height: 720 }, size2x: { width: 1080, height: 1440 }, bases: {} };
  }
  if (!cached) {
    const pieces = JSON.parse(readFileSync(path.join(dir, 'pieces.json'), 'utf8'));
    cached = { pieces, v: version() };
  }
  // Timed pieces (SANTA HAT from 27 Dec 2026 00:00 UK) leave the manifest once expired.
  const pieces = Object.fromEntries(Object.entries(cached.pieces).filter(([id]) => !pieceExpired(id)));
  const v = cached.v;
  const url = (sub, file) => `${origin}/avatar/${sub}/${file}.png?v=${v}`;
  const names = Object.fromEntries((wardrobe || []).map((item) => [item.id, item]));
  const bases = {};
  for (const base of BASES) {
    const body = { lower: url(base, 'lower-body'), upper: url(base, 'upper-body') };
    if (hasPng(`${base}/2x`, 'lower-body')) body.lower2x = url(`${base}/2x`, 'lower-body');
    if (hasPng(`${base}/2x`, 'upper-body')) body.upper2x = url(`${base}/2x`, 'upper-body');
    bases[base] = {
      body,
      pieces: Object.fromEntries(
        Object.entries(pieces).map(([id, piece]) => {
          const row = { layer: piece.layer, file: `${piece.file}.png`, url: url(base, piece.file) };
          if (hasPng(`${base}/2x`, piece.file)) row.url2x = url(`${base}/2x`, piece.file);
          return [id, row];
        }),
      ),
    };
  }
  return {
    ok: true,
    live: true,
    draft: false,
    version: v,
    size: { width: 540, height: 720 },
    size2x: { width: 1080, height: 1440 },
    order: 'Draw lower first (the legs piece, else body.lower), then upper (the outer piece, else the top piece, else body.upper), then head (fit.head, if any) on top.',
    slots: ['top', 'outer', 'legs', 'head'],
    layers: ['lower', 'upper', 'head'],
    pieces: Object.fromEntries(
      Object.entries(pieces).map(([id, piece]) => [
        id,
        { name: names[id]?.name ?? null, slot: names[id]?.slot ?? null, level: names[id]?.level ?? null, layer: piece.layer, icon: url('icons', piece.icon) },
      ]),
    ),
    bases,
  };
}

/** Returns true when the request was an /avatar/ asset and has been answered. */
export function handleAvatarAsset(req, res, url) {
  const match = url.pathname.match(/^\/avatar\/((?:male|female)(?:\/2x)?|icons)\/([a-z0-9-]+\.png)$/);
  if (!match) return false;
  if (match[1] !== 'icons' && !avatarArtLive()) {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    res.end('Not found');
    return true;
  }
  const file = path.join(dir, match[1], match[2]);
  if (!existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    res.end('Not found');
    return true;
  }
  const { size, mtimeMs } = statSync(file);
  const etag = `"${match[1]}-${match[2]}-${size}-${Math.floor(mtimeMs)}"`;
  const headers = {
    'Content-Type': 'image/png',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600, stale-while-revalidate=86400',
    ETag: etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  createReadStream(file).pipe(res);
  return true;
}

/**
 * Server-side composite of a fit for previews/checks: lower, then upper, then head on top.
 * Same rules as the clients: legs piece else body.lower; outer piece else top piece else body.upper;
 * head only when fit.head names a head-layer piece. fit.head null/unknown = no hat.
 * scale 2 uses the 1080x1440 2x layers when present.
 */
export async function compositeAvatar(base, fit, { scale = 2 } = {}) {
  const { createRequire } = await import('node:module');
  const sharp = createRequire(import.meta.url)('sharp');
  const b = BASES.includes(base) ? base : 'male';
  const pieces = JSON.parse(readFileSync(path.join(dir, 'pieces.json'), 'utf8'));
  const f = fit && typeof fit === 'object' ? fit : {};
  const layerFile = (id, layer) => (id && pieces[id] && pieces[id].layer === layer ? pieces[id].file : null);
  const lower = layerFile(f.legs, 'lower') || 'lower-body';
  const upper = layerFile(f.outer, 'upper') || layerFile(f.top, 'upper') || 'upper-body';
  const head = pieceExpired(f.head) ? null : layerFile(f.head, 'head');
  const pick = (stem) => {
    const hi = path.join(dir, b, '2x', stem + '.png');
    return scale === 2 && existsSync(hi) ? hi : path.join(dir, b, stem + '.png');
  };
  const stack = [lower, upper, ...(head ? [head] : [])];
  const [first, ...rest] = stack.map(pick);
  return sharp(first).composite(rest.map((input) => ({ input, top: 0, left: 0 }))).png().toBuffer();
}
