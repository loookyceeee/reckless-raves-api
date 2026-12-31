// Offline checks for the persistent Behold follower cache.
//   node scripts/behold-check.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBeholdCache } from '../server/behold-cache.mjs';

const HOUR = 3600 * 1000;
const root = mkdtempSync(path.join(os.tmpdir(), 'behold-check-'));
const realFetch = globalThis.fetch;
const realNow = Date.now;
const realLog = console.log;
const realError = console.error;
let now = Date.parse('2026-12-31T14:00:00Z');
let calls = 0;
let response = () => json({ followersCount: 15000 });
let logs = [];
let dirs = 0;
const feed = 'https://example.test/feed';
const productionFeed = 'https://feeds.behold.so/QwkWVETv9y8RYWiiMIg9';

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers });
}
Date.now = () => now;
globalThis.fetch = async (url) => {
  if (String(url) !== feed && String(url) !== productionFeed) throw new Error('offline test');
  calls += 1;
  return response();
};
console.log = (...args) => { logs.push(args.join(' ')); };
console.error = (...args) => { logs.push(args.join(' ')); };

function boot(dir, legacy) {
  const cache = createBeholdCache({ userAgent: 'test' });
  cache.init(dir, legacy);
  return cache;
}
function fresh() {
  const dir = path.join(root, String(++dirs));
  mkdirSync(dir);
  return dir;
}

try {
  delete process.env.BEHOLD_REFRESH_MS;
  process.env.BEHOLD_FEED_URL = feed;
  const dir = fresh();
  let cache = boot(dir);
  assert.equal(cache.count(), null);
  await Promise.all([cache.refresh(), cache.refresh(), cache.refresh()]);
  assert.equal(calls, 1, 'concurrent refreshes share one request');
  assert.equal(cache.count(), 15000);

  for (let i = 0; i < 17; i++) {
    now += 20 * 60 * 1000;
    await cache.refresh();
  }
  assert.equal(calls, 1, '20-minute content refreshes do not refetch');
  cache = boot(dir);
  assert.equal(cache.count(), 15000);
  await cache.refresh();
  assert.equal(calls, 1, 'restart does not refetch');
  now = Date.parse('2026-12-31T20:00:00Z');

  const failures = [
    () => json({ error: 'pausedByOverage' }, 402),
    () => json({}, 429),
    () => json({}, 500),
    () => json({ followersCount: null }),
    () => json({ followersCount: -1 }),
    () => new Response('not json', { status: 200 }),
    () => { throw new Error('network ' + feed); },
  ];
  for (const failure of failures) {
    response = failure;
    const before = calls;
    await cache.refresh();
    assert.equal(calls, before + 1);
    assert.equal(cache.count(), 15000);
    cache = boot(dir);
    assert.equal(cache.count(), 15000);
    now += 6 * HOUR - 1;
    await cache.refresh();
    assert.equal(calls, before + 1, 'failed request waits for the next window');
    now += 1;
  }

  response = () => json({}, 429, { 'Retry-After': String(24 * 3600) });
  await cache.refresh();
  let before = calls;
  now += 23 * HOUR;
  await cache.refresh();
  assert.equal(calls, before, 'longer Retry-After is respected');
  now += HOUR;

  response = () => json({ followersCount: 0 });
  await cache.refresh();
  assert.equal(cache.count(), 0, 'recovery replaces the cached count, including zero');

  const crashDir = fresh();
  cache = boot(crashDir);
  let during;
  response = () => {
    during = JSON.parse(readFileSync(path.join(crashDir, 'behold-instagram.json'), 'utf8'));
    return json({ followersCount: 16000 });
  };
  await cache.refresh();
  assert.equal(during.lastStatus, 'pending', 'schedule is saved before the request');

  process.env.BEHOLD_REFRESH_MS = String(8 * HOUR);
  now += 6 * HOUR;
  await cache.refresh();
  before = calls;
  now += 7 * HOUR;
  await cache.refresh();
  assert.equal(calls, before);
  now += HOUR;
  await cache.refresh();
  assert.equal(calls, before + 1, 'longer configured interval is used');

  process.env.BEHOLD_REFRESH_MS = '1';
  now += 5 * HOUR;
  await cache.refresh();
  assert.equal(calls, before + 1, 'configuration cannot go below six hours');
  delete process.env.BEHOLD_REFRESH_MS;

  const empty = boot(fresh());
  response = () => json({}, 402);
  await empty.refresh();
  assert.equal(empty.count(), null);

  process.env.BEHOLD_FEED_URL = productionFeed;
  const seededDir = fresh();
  let seeded = boot(seededDir);
  assert.equal(seeded.count(), 14125);
  await seeded.refresh();
  seeded = boot(seededDir);
  assert.equal(seeded.count(), 14125);

  response = () => json({ followersCount: 17000 });
  now += 6 * HOUR;
  await seeded.refresh();
  assert.equal(boot(seededDir).count(), 17000, 'seed never overwrites newer data');

  const corruptDir = fresh();
  writeFileSync(path.join(corruptDir, 'behold-instagram.json'), '{bad');
  const corrupt = boot(corruptDir);
  before = calls;
  await corrupt.refresh();
  assert.equal(calls, before);
  assert.equal(corrupt.count(), 14125);

  // Integration: content startup and requests serve the persisted value.
  process.env.CONTENT_REFRESH = 'off';
  const { initContent, handleContent, refreshContent } = await import('../server/content.mjs');
  const integration = fresh();
  writeFileSync(path.join(integration, 'content.json'), JSON.stringify({
    updatedAt: new Date(now).toISOString(), records: [], events: [], products: [], status: {},
  }));
  initContent(integration);
  response = () => json({}, 402);
  before = calls;
  await refreshContent();
  await refreshContent();
  assert.equal(calls, before + 1);
  for (let i = 0; i < 3; i++) {
    await handleContent({}, { setHeader() {} }, (_res, status, body) => {
      assert.equal(status, 200);
      assert.equal(body.instagram.followers_count, 14125);
      assert.equal(body.tiktok.username, 'recklessravesbelfast');
    });
  }
  initContent(integration);
  await refreshContent();
  assert.equal(calls, before + 1);

  assert.ok(logs.every((line) => !line.includes(feed) && !line.includes(productionFeed)), 'feed URL is not logged');
  realLog('Behold cache checks passed');
} finally {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  console.log = realLog;
  console.error = realError;
  rmSync(root, { recursive: true, force: true });
}
