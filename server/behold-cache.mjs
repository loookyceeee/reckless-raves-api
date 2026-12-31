import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const HOUR = 60 * 60 * 1000;
export const DEFAULT_BEHOLD_REFRESH_MS = 6 * HOUR;

// Last saved successful /api/content response, recorded 21 Dec 2026. Used only
// when this feed has no newer persisted value.
const RECKLESS_FEED = 'https://feeds.behold.so/QwkWVETv9y8RYWiiMIg9';
const RECORDED = { followers_count: 14125, lastSuccessAt: '2026-12-21T13:29:38.278Z' };

export function beholdRefreshMs() {
  const raw = (process.env.BEHOLD_REFRESH_MS || '').trim();
  const n = raw ? Number(raw) : NaN;
  // Six hours is the minimum, so a mistyped value cannot exhaust the free plan.
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BEHOLD_REFRESH_MS;
  return Math.min(Math.max(Math.ceil(n), DEFAULT_BEHOLD_REFRESH_MS), 365 * 24 * HOUR);
}

export function beholdFollowerCount(data) {
  const raw = data && typeof data === 'object' ? data.followersCount : undefined;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function validCount(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

function retryAfterMs(res, now) {
  const raw = res.headers?.get?.('retry-after');
  if (!raw) return 0;
  let ms = 0;
  if (/^\d+(?:\.\d+)?$/.test(raw.trim())) ms = Math.ceil(Number(raw) * 1000);
  else {
    const at = Date.parse(raw);
    if (Number.isFinite(at)) ms = Math.max(0, at - now);
  }
  return Math.min(ms, 365 * 24 * HOUR);
}

// Only dates supplied by Behold are logged; never log the feed URL or full body.
function resetHint(res, data) {
  const candidates = [
    res.headers?.get?.('x-ratelimit-reset'),
    res.headers?.get?.('ratelimit-reset'),
    data?.resetAt,
    data?.resetsAt,
    data?.reset_at,
    data?.resets_at,
  ];
  for (const value of candidates) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const s = String(value).trim();
    let ms = NaN;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      ms = n > 1e12 ? n : n > 1e9 ? n * 1000 : Date.now() + n * 1000;
    } else if (/^\d{4}-\d{2}-\d{2}/.test(s)) ms = Date.parse(s);
    if (Number.isFinite(ms) && Math.abs(ms) < 8.64e15) return new Date(ms).toISOString();
  }
  return null;
}

export function createBeholdCache({ userAgent }) {
  let dir = '';
  let cache = null;
  let inflight = null;

  const file = () => path.join(dir, 'behold-instagram.json');

  function save() {
    if (!dir) return false;
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = file() + '.tmp';
      writeFileSync(tmp, JSON.stringify(cache));
      renameSync(tmp, file());
      return true;
    } catch {
      console.error('Behold cache persist failed');
      return false;
    }
  }

  function seed(legacy) {
    const url = (process.env.BEHOLD_FEED_URL || '').trim();
    let count = null;
    let at = null;
    if (legacy && typeof legacy === 'object' && validCount(legacy.followers_count)) {
      count = legacy.followers_count;
    } else if (url === RECKLESS_FEED) {
      count = RECORDED.followers_count;
      at = RECORDED.lastSuccessAt;
    }
    return { followers_count: count, lastSuccessAt: at, lastAttemptAt: null, nextFetchAt: 0, lastStatus: null };
  }

  function normalize(saved, legacy) {
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return seed(legacy);
    const base = validCount(saved.followers_count)
      ? { followers_count: saved.followers_count, lastSuccessAt: saved.lastSuccessAt || null }
      : seed(legacy);
    return {
      followers_count: base.followers_count,
      lastSuccessAt: base.lastSuccessAt,
      lastAttemptAt: typeof saved.lastAttemptAt === 'string' ? saved.lastAttemptAt : null,
      nextFetchAt: Number.isFinite(saved.nextFetchAt) ? saved.nextFetchAt : 0,
      lastStatus: saved.lastStatus ?? null,
    };
  }

  function init(directory, legacy) {
    dir = directory;
    let saved = null;
    try {
      if (existsSync(file())) saved = JSON.parse(readFileSync(file(), 'utf8'));
    } catch {
      console.error('Behold cache read failed');
      // An unreadable cache should not trigger an immediate upstream request.
      cache = seed(legacy);
      cache.nextFetchAt = Date.now() + beholdRefreshMs();
      save();
      return;
    }
    cache = normalize(saved, legacy);
    if ((process.env.BEHOLD_FEED_URL || '').trim()) save();
  }

  function refresh() {
    if (inflight) return inflight;
    inflight = (async () => {
      const url = (process.env.BEHOLD_FEED_URL || '').trim();
      if (!url || !dir) return;
      if (!cache) init(dir);
      const started = Date.now();
      if (started < cache.nextFetchAt) return;

      // Record the attempt before contacting Behold so a restart or crash in
      // the middle of the request cannot fetch the feed again early.
      cache.lastAttemptAt = new Date(started).toISOString();
      cache.nextFetchAt = started + beholdRefreshMs();
      cache.lastStatus = 'pending';
      if (!save()) {
        console.error('Behold feed skipped: unable to save fetch schedule');
        return;
      }

      let status = null;
      let delay = beholdRefreshMs();
      let reset = null;
      let success = false;
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': userAgent, Accept: '*/*' },
          redirect: 'follow',
          signal: AbortSignal.timeout(8000),
        });
        status = res.status;
        let data = null;
        try { data = await res.json(); } catch { /* handled below */ }
        if (res.ok) {
          const count = beholdFollowerCount(data);
          if (count == null) throw new Error('missing count');
          cache.followers_count = count;
          cache.lastSuccessAt = new Date().toISOString();
        } else {
          delay = Math.max(delay, retryAfterMs(res, Date.now()));
          reset = resetHint(res, data);
          throw new Error('http');
        }
        cache.lastStatus = status;
        success = true;
      } catch {
        cache.lastStatus = status ?? 'error';
        if (status == null) status = 'network error';
      }
      const finished = Date.now();
      cache.nextFetchAt = finished + delay;
      save();
      const next = new Date(cache.nextFetchAt).toISOString();
      if (success) {
        console.log('Behold feed updated; next fetch ' + next);
      } else {
        console.error('Behold feed failed (' + status + '); keeping last good count; next fetch ' + next + (reset ? '; reset ' + reset : ''));
      }
    })().finally(() => { inflight = null; });
    return inflight;
  }

  function count() {
    return cache && validCount(cache.followers_count) ? cache.followers_count : null;
  }

  return { init, refresh, count };
}
