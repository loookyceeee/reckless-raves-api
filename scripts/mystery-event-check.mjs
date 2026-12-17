// Checks for the mystery night card (The Temple, Sat 01 May 2027) in /api/content.
// Run: node scripts/mystery-event-check.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MYSTERY_ID, revealText, withMysteryEvent, mysteryRevealed, renderMysteryPoster,
} from '../server/mystery-event.mjs';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log('ok', name); };
const T = (iso) => Date.parse(iso);

const base = [
  { id: 'temple-009', skiddleId: '42853722', startDate: '2026-12-26T15:00:00+00:00', endDate: '2026-12-26T23:00:00+00:00', title: 'THE TEMPLE 009', subtitle: 'BOXING DAY SPECIAL', venue: 'The Temple', ticketsUrl: 'https://www.skiddle.com/e/42853722' },
  { id: 'e43187226', skiddleId: '43187226', startDate: '2026-12-31T21:00:00+00:00', endDate: '2027-01-01T02:00:00+00:00', title: 'LOCATION X', subtitle: 'NYE SPECIAL', venue: 'Location X', ticketsUrl: 'https://www.skiddle.com/e/43187226' },
];
const ids = (list) => list.map((e) => e.id);

check('countdown format matches the website (REVEAL 10D 22H 58M 35S)', () => {
  const at = T('2026-12-28T14:00:00Z') - (((10 * 24 + 22) * 60 + 58) * 60 + 35) * 1000;
  assert.equal(revealText(at), 'REVEAL 10D 22H 58M 35S');
});
check('countdown zero-pads H/M/S, days unpadded', () => {
  assert.equal(revealText(T('2026-12-28T14:00:00Z') - (2 * 86400 + 3 * 3600 + 4 * 60 + 5) * 1000), 'REVEAL 2D 03H 04M 05S');
});
check('1 second before reveal still counts down', () => {
  assert.equal(revealText(T('2026-12-28T13:59:59Z')), 'REVEAL 0D 00H 00M 01S');
});
check('exactly 28 Dec 2026 14:00 UK -> REVEALING SOON', () => {
  assert.equal(revealText(T('2026-12-28T14:00:00Z')), 'REVEALING SOON');
  assert.equal(revealText(T('2026-12-28T14:00:00.999Z')), 'REVEALING SOON');
});
check('after reveal, before the real listing -> REVEALING SOON and still shown', () => {
  const out = withMysteryEvent(base, T('2027-01-10T12:00:00Z'));
  const m = out.find((e) => e.id === MYSTERY_ID);
  assert.equal(m.subtitle, 'REVEALING SOON');
});
check('entry shape: 11 question marks, Temple, no ticket link, mystery:true, no skiddleId', () => {
  const m = withMysteryEvent(base, T('2026-12-17T15:00:00Z')).find((e) => e.id === MYSTERY_ID);
  assert.equal(m.title, '???????????');
  assert.equal(m.title.length, 11);
  assert.equal(m.venue, 'The Temple');
  assert.equal(m.city, 'Belfast');
  assert.equal(m.dateBadge, '01.05');
  assert.equal(m.weekday, 'Saturday');
  assert.equal(m.ticketsUrl, '');
  assert.equal(m.ticketsUrlFull, '');
  assert.equal(m.mystery, true);
  assert.equal(m.skiddleId, undefined);
  assert.equal(m.ticketStatus, undefined);
  assert.deepEqual(m.lineup, []);
  assert.match(m.subtitle, /^REVEAL \d+D \d{2}H \d{2}M \d{2}S$/);
});
check('merged in date order after the December nights; input list untouched', () => {
  const input = base.map((e) => ({ ...e }));
  const out = withMysteryEvent(input, T('2026-12-17T15:00:00Z'));
  assert.deepEqual(ids(out), ['temple-009', 'e43187226', MYSTERY_ID]);
  assert.equal(input.length, 2);
});
check('empty feed still gets the card', () => {
  assert.deepEqual(ids(withMysteryEvent([], T('2026-12-17T15:00:00Z'))), [MYSTERY_ID]);
});
check('dedupe: never two mystery cards', () => {
  const once = withMysteryEvent(base, T('2026-12-17T15:00:00Z'));
  const twice = withMysteryEvent(once, T('2026-12-17T15:00:00Z'));
  assert.equal(twice.filter((e) => e.id === MYSTERY_ID).length, 1);
});
check('hidden once a real Temple night on 01.05.2027 is listed', () => {
  const real = { id: 'e44000001', skiddleId: '44000001', startDate: '2027-05-01T21:00:00+01:00', endDate: '2027-05-02T04:00:00+01:00', title: 'THE TEMPLE 010', subtitle: '', venue: 'The Temple' };
  assert.equal(mysteryRevealed([...base, real]), true);
  assert.deepEqual(ids(withMysteryEvent([...base, real], T('2026-12-29T12:00:00Z'))), ['temple-009', 'e43187226', 'e44000001']);
});
check('real Temple night detected by UK day even if listed in UTC (00:30 BST = previous UTC day)', () => {
  const real = { id: 'x', startDate: '2027-04-30T23:30:00Z', title: 'SOMETHING', subtitle: 'TEMPLE SPECIAL', venue: '' };
  assert.equal(mysteryRevealed([real]), true);
});
check('a non-Temple night on 01.05.2027 does not hide it', () => {
  const other = { id: 'y', startDate: '2027-05-01T21:00:00+01:00', title: 'LOCATION X', subtitle: '', venue: 'Location X' };
  assert.ok(ids(withMysteryEvent([...base, other], T('2026-12-29T12:00:00Z'))).includes(MYSTERY_ID));
});
check('a Temple night on another date does not hide it', () => {
  assert.equal(mysteryRevealed(base), false);
});
check('end boundary: shown until 02.05.2027 04:00 UK, gone after', () => {
  assert.ok(ids(withMysteryEvent([], T('2027-05-02T02:59:59Z'))).includes(MYSTERY_ID));
  assert.ok(ids(withMysteryEvent([], T('2027-05-02T03:00:00Z'))).includes(MYSTERY_ID));
  assert.deepEqual(ids(withMysteryEvent([], T('2027-05-02T03:00:01Z'))), []);
});
check('MYSTERY_EVENT=off hides it (kill switch)', () => {
  process.env.MYSTERY_EVENT = 'off';
  try { assert.deepEqual(ids(withMysteryEvent(base, T('2026-12-17T15:00:00Z'))), ['temple-009', 'e43187226']); }
  finally { delete process.env.MYSTERY_EVENT; }
});

const poster = await renderMysteryPoster('REVEAL 10D 22H 58M 35S');
{
  const { createRequire } = await import('node:module');
  const sharp = createRequire(import.meta.url)('sharp');
  const meta = await sharp(poster).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 1080);
  assert.equal(meta.height, 1440);
}

// ---- Live server: /api/content and the poster route, with a cached feed on disk ----
const dir = mkdtempSync(path.join(os.tmpdir(), 'rr-mystery-'));
writeFileSync(path.join(dir, 'content.json'), JSON.stringify({ updatedAt: new Date().toISOString(), records: [], events: base, products: [], status: {} }));
const port = 4890 + Math.floor(Math.random() * 100);
const child = spawn(process.execPath, ['server/serve.mjs'], {
  cwd: path.join(path.dirname(new URL(import.meta.url).pathname), '..'),
  env: { ...process.env, DATA_DIR: dir, CONTENT_REFRESH: 'off', PORT: String(port) },
  stdio: 'ignore',
});
try {
  let content = null;
  for (let i = 0; i < 60 && !content; i += 1) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/content`); if (r.ok) content = await r.json(); } catch { /* starting */ }
    if (!content) await new Promise((r) => setTimeout(r, 250));
  }
  check('server /api/content includes the mystery card last', () => {
    assert.ok(content, 'server did not answer');
    assert.deepEqual(ids(content.events), ['temple-009', 'e43187226', MYSTERY_ID]);
  });
  const m = content.events.find((e) => e.id === MYSTERY_ID);
  const img = await fetch(`http://127.0.0.1:${port}${m.image}&w=360`);
  const imgBuf = Buffer.from(await img.arrayBuffer());
  const { createRequire } = await import('node:module');
  const meta = await createRequire(import.meta.url)('sharp')(imgBuf).metadata();
  check('server poster route serves the card image at w=360', () => {
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
    assert.equal(meta.width, 360);
    assert.equal(meta.height, 480);
  });
  check('mystery card is not written into the cached content.json / event index', () => {
    assert.ok(!readFileSync(path.join(dir, 'content.json'), 'utf8').includes(MYSTERY_ID));
    if (existsSync(path.join(dir, 'event-index.json'))) assert.ok(!readFileSync(path.join(dir, 'event-index.json'), 'utf8').includes(MYSTERY_ID));
  });
} finally {
  child.kill();
}
console.log(`\n${passed} checks passed`);
