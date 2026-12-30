// Drive-hosted photo albums for GET /api/gallery.
//
// The other albums are scraped from the Squarespace gallery pages on
// recklessraves.co.uk. An album listed here is read straight from a public
// Google Drive folder instead (one subfolder per artist), so it can go into the
// app before, or without, a website page. Photos are served by this API from
// /api/gallery-photo/<drive file id>.jpg?w=<width>, resized for phones and
// cached on the data disk.
//
// If the Squarespace page for the same slug later has photos, that page wins
// and the Drive copy steps aside, so the album never shows twice.
import { createReadStream, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
let sharpLib = null;
function sharp() {
  if (!sharpLib) sharpLib = require('sharp');
  return sharpLib;
}

export const driveAlbums = [
  {
    id: 'the-temple-009',
    title: 'BOXING DAY · THE TEMPLE 009',
    credit: 'PHOTOS: DMK VISUALS',
    folderId: process.env.BOXING_DAY_GALLERY_FOLDER_ID || '15_UAe6PHF3pfDDbL2akBqLIbWui48CGF',
    // Artist subfolders in this order; any other subfolder (e.g. "Crowd Images")
    // follows in Drive order. Folders named here as ignored are skipped.
    order: ['CLRK', 'ETHAN MITCHELL', 'HEADSTORM', 'KHAYTO', 'TOZA', 'UMBRA', 'VOIDRAGE'],
    ignore: ['INVOICES'],
    tail: ['CROWD', 'CROWD IMAGES', 'CROWDS'],
  },
];

const WIDTHS = new Set([750, 1200, 1500, 1600]);
const LIST_TTL_MS = 30 * 60 * 1000;
const UA = 'Mozilla/5.0 (compatible; RecklessRavesAPI/1.0)';

let dataDir = '';
let cacheDir = '';
const listCache = new Map(); // album id -> { at, photos }
const known = new Set(); // drive file ids that belong to a Drive album
const inflight = new Map();

export function initDriveGallery(dir) {
  dataDir = dir;
  cacheDir = path.join(dir, 'gallery-cache');
}

function decode(value) {
  return String(value || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}

async function listFolder(id) {
  let html = '';
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(`https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(id)}`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(String(res.status));
      html = await res.text();
      if (html.includes('flip-entries') || html.includes('flip-entry')) { lastError = null; break; }
      // An empty folder has no entries; accept a real (empty) folder view too.
      if (/folder/i.test(html) && !/accounts\.google\.com|ServiceLogin/i.test(html)) { lastError = null; break; }
      lastError = new Error('not a folder view');
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  if (lastError) throw new Error(`Drive folder ${id}: ${lastError instanceof Error ? lastError.message : lastError}`);
  const entries = [];
  for (const m of html.matchAll(/<div class="flip-entry" id="entry-([A-Za-z0-9_-]+)"[\s\S]*?<div class="flip-entry-title">([^<]*)<\/div>/g)) {
    const block = m[0];
    const folder = block.includes('/drive/folders/') || /folder/i.test((block.match(/flip-entry-list-icon[\s\S]*?<img src="([^"]*)"/) || [])[1] || '');
    entries.push({ id: m[1], name: decode(m[2]).trim(), folder });
  }
  return entries;
}

const key = (name) => String(name || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

function byName(a, b) {
  return a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' });
}

/** Photos of one Drive album in display order, each tagged with its artist folder. */
async function listAlbumPhotos(album) {
  const top = await listFolder(album.folderId);
  const ignore = new Set((album.ignore || []).map(key));
  const tail = new Set((album.tail || []).map(key));
  const order = (album.order || []).map(key);
  const folders = top.filter((e) => e.folder && !ignore.has(key(e.name)));
  const rank = (f) => {
    const k = key(f.name);
    if (tail.has(k)) return 2000;
    const i = order.indexOf(k);
    return i === -1 ? 1000 : i;
  };
  folders.sort((a, b) => rank(a) - rank(b));
  const photos = [];
  for (const f of folders) {
    const files = (await listFolder(f.id)).filter((e) => !e.folder && /\.(jpe?g|png|webp)$/i.test(e.name)).sort(byName);
    for (const file of files) photos.push({ fileId: file.id, name: file.name, artist: f.name.toUpperCase() });
  }
  for (const file of top.filter((e) => !e.folder && /\.(jpe?g|png|webp)$/i.test(e.name)).sort(byName)) {
    photos.push({ fileId: file.id, name: file.name, artist: '' });
  }
  return photos;
}

async function albumPhotos(album) {
  const hit = listCache.get(album.id);
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.photos;
  try {
    const photos = await listAlbumPhotos(album);
    if (photos.length) {
      listCache.set(album.id, { at: Date.now(), photos });
      for (const p of photos) known.add(p.fileId);
      return photos;
    }
  } catch (error) {
    console.error('Drive gallery list failed', album.id, error instanceof Error ? error.message : error);
  }
  return hit ? hit.photos : [];
}

const photoPath = (fileId, w) => `/api/gallery-photo/${fileId}.jpg?w=${w}`;

async function measure(fileId) {
  try {
    const res = await fetch(`https://drive.google.com/thumbnail?id=${fileId}&sz=w400`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const meta = await sharp()(Buffer.from(await res.arrayBuffer())).metadata();
    if (meta.width && meta.height) return meta.width / meta.height;
  } catch {
    return null;
  }
  return null;
}

/** Same rule as the scraped albums: the widest landscape shot from a sample of 12, else the first photo. */
async function chooseCover(photos) {
  const n = photos.length;
  const sample = n <= 12 ? photos : [...new Set(Array.from({ length: 12 }, (_, i) => photos[Math.floor((i * (n - 1)) / 11)]))];
  const measured = (await Promise.all(sample.map(async (p) => ({ p, ratio: await measure(p.fileId) })))).filter((m) => m.ratio);
  const wide = measured.filter((m) => m.ratio >= 1.15).sort((a, b) => b.ratio - a.ratio);
  return (wide[0]?.p || photos[0]).fileId;
}

/** Drive albums shaped like the scraped ones. `skipIds` = albums the website already supplies. */
export async function loadDriveAlbums(skipIds = new Set()) {
  const out = [];
  for (const album of driveAlbums) {
    if (skipIds.has(album.id)) continue;
    const photos = await albumPhotos(album);
    if (!photos.length) continue;
    const cover = await chooseCover(photos);
    const groups = [];
    for (const p of photos) {
      const last = groups[groups.length - 1];
      if (last && last.artist === p.artist) last.count += 1;
      else groups.push({ artist: p.artist, count: 1 });
    }
    out.push({
      id: album.id,
      title: album.title,
      credit: album.credit,
      count: photos.length,
      coverUrl: photoPath(cover, 1200),
      coverThumb: photoPath(cover, 750),
      groups,
      images: photos.map((p) => ({
        id: `${p.fileId}.jpg`,
        artist: p.artist,
        url: photoPath(p.fileId, 1600),
        thumb: photoPath(p.fileId, 750),
        full: photoPath(p.fileId, 1500),
      })),
    });
  }
  return out;
}

async function sourceBuffer(fileId) {
  // Prefer Drive's own resized copy (long edge 2048) over the multi-MB original.
  for (const url of [`https://drive.google.com/thumbnail?id=${fileId}&sz=s2048`, `https://drive.google.com/uc?export=download&id=${fileId}`]) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const meta = await sharp()(buf).metadata();
      if (meta.width && Math.max(meta.width, meta.height) >= 1200) return buf;
      if (url.includes('uc?')) return buf;
    } catch {
      // try the next source
    }
  }
  throw new Error('drive download failed');
}

const sources = new Map(); // fileId -> promise of the source buffer, shared by sizes rendered together

async function renderPhoto(fileId, w) {
  const dir = path.join(cacheDir, fileId);
  const target = path.join(dir, `w${w}.jpg`);
  if (existsSync(target)) return target;
  const jobKey = `${fileId}:${w}`;
  if (!inflight.has(jobKey)) {
    inflight.set(jobKey, (async () => {
      if (!sources.has(fileId)) {
        const p = sourceBuffer(fileId);
        sources.set(fileId, p);
        p.finally(() => setTimeout(() => sources.delete(fileId), 60000)).catch(() => {});
      }
      const buf = await sources.get(fileId);
      mkdirSync(dir, { recursive: true });
      const out = await sharp()(buf).rotate().resize({ width: w, height: w, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80, mozjpeg: true }).toBuffer();
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, out);
      renameSync(tmp, target);
      return target;
    })().finally(() => inflight.delete(jobKey)));
  }
  return inflight.get(jobKey);
}

/** GET /api/gallery-photo/<drive file id>.jpg?w=750|1200|1500|1600 */
export async function handleGalleryPhoto(req, res, url) {
  const m = url.pathname.match(/^\/api\/gallery-photo\/([A-Za-z0-9_-]{10,80})\.jpg$/);
  const fileId = m ? m[1] : '';
  const w = Number(url.searchParams.get('w') || 1600);
  const notFound = () => {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    res.end('Not found');
  };
  if (!fileId || !WIDTHS.has(w)) return notFound();
  if (!known.has(fileId)) {
    // After a restart nothing is listed yet: load the album lists first.
    for (const album of driveAlbums) await albumPhotos(album);
    if (!known.has(fileId)) return notFound();
  }
  let file;
  try {
    file = await renderPhoto(fileId, w);
  } catch (error) {
    console.error('Gallery photo failed', fileId, error instanceof Error ? error.message : error);
    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    res.end('Photo unavailable');
    return;
  }
  const { size } = statSync(file);
  res.writeHead(200, {
    'Content-Type': 'image/jpeg',
    'Content-Length': size,
    'Cache-Control': 'public, max-age=604800, stale-while-revalidate=2592000',
    'Access-Control-Allow-Origin': '*',
  });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(file).pipe(res);
}

export function isGalleryPhotoPath(pathname) {
  return pathname.startsWith('/api/gallery-photo/');
}
