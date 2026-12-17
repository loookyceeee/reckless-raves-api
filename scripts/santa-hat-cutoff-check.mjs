// Checks the automatic SANTA HAT cutoff (midnight UK going into 27 Dec 2026 = 2026-12-27T00:00:00Z).
//   node scripts/santa-hat-cutoff-check.mjs
// Starts local servers with the clock on either side of the cutoff (env override
// SANTA_HAT_EXPIRES_AT in the past = after the cutoff, in the future = before it) and checks:
// config + manifest drop santa-hat, owned lists drop it even though the Owned tab still grants it,
// equip is ignored, saved head=santa-hat is served as null and cleaned from accounts.json (boot sweep),
// social looks show head null, manifest caching can't outlive the cutoff, old clients keep working,
// and the composite draws no hat. Also checks the real default cutoff value and the "never" override.
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'test-auth-secret-santa-cutoff';
const CUTOFF = Date.parse('2026-12-27T00:00:00Z');
const OWNER = 'owner@example.com';
const OWNER_B = 'owner-b@example.com'; // saved hat, never calls /api/crew (only social + boot sweep)
const sharp = createRequire(import.meta.url)('sharp');

let passes = 0, failures = 0;
function check(cond, label, extra) {
  if (cond) { passes += 1; console.log('ok   ' + label); }
  else { failures += 1; console.log('FAIL ' + label + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 400) : '')); }
}
function token(email) {
  const body = Buffer.from(JSON.stringify({ email, exp: Date.now() + 86400000 })).toString('base64url');
  return body + '.' + createHmac('sha256', SECRET).update(body).digest('base64url');
}
async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

function seedDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'rr-santa-cutoff-'));
  writeFileSync(path.join(dir, 'xp-ledger.json'), JSON.stringify({ emails: { [OWNER]: { xp: 8000 }, [OWNER_B]: { xp: 0 } } }));
  const fit = { top: 'skate-tee', outer: null, legs: 'barrel-jeans', head: 'santa-hat' };
  writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({
    [OWNER]: { xp: 0, fit: { ...fit }, fitSet: true, avatarBase: 'male', createdAt: '2026-12-20T00:00:00Z' },
    [OWNER_B]: { xp: 0, fit: { ...fit }, fitSet: true, avatarBase: 'female', createdAt: '2026-12-20T00:00:00Z' },
  }));
  return dir;
}

async function startServer(extraEnv, dir = seedDir()) {
  const port = await freePort();
  const env = { ...process.env, DATA_DIR: dir, HOST: '127.0.0.1', PORT: String(port), AUTH_SECRET: SECRET, AVATAR_ART_LIVE: '1', SOCIAL_TEST_EMAILS: OWNER + ',' + OWNER_B, ...extraEnv };
  for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_DRIVE_FOLDER_ID', 'XP_SHEET_ID', 'CREW_RESET_ID', 'CREW_CODES', 'CREW_CODES_LOADED', 'PIN_SETUP_LIVE', 'SOCIAL_LIVE']) delete env[key];
  for (const [k, v] of Object.entries(extraEnv)) if (v === undefined) delete env[k];
  const child = spawn(process.execPath, ['server/serve.mjs'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/health')).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  async function call(method, pathname, { as, json } = {}) {
    const headers = {};
    if (as) headers.Authorization = 'Bearer ' + token(as);
    if (json !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + pathname, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
    const buf = Buffer.from(await res.arrayBuffer());
    let body = null;
    try { body = JSON.parse(buf.toString('utf8')); } catch { body = null; }
    return { status: res.status, body, buf, headers: res.headers };
  }
  const stop = () => new Promise((r) => { child.once('exit', r); child.kill(); });
  return { call, stop, dir, err: () => err };
}

const savedFit = (dir, email) => JSON.parse(readFileSync(path.join(dir, 'accounts.json'), 'utf8'))[email]?.fit;
const hasHat = (man) => Boolean(man?.pieces?.['santa-hat'] || man?.bases?.male?.pieces?.['santa-hat'] || man?.bases?.female?.pieces?.['santa-hat']);

/* 0. unit: default cutoff + overrides, with the clock before / after */
{
  const crew = await import(new URL('../server/crew.mjs', import.meta.url));
  crew.initCrew('');
  delete process.env.SANTA_HAT_EXPIRES_AT; delete process.env.CREW_ITEM_EXPIRY;
  check(crew.pieceExpiry('santa-hat') === CUTOFF, 'default cutoff is 2026-12-27T00:00:00Z', crew.pieceExpiry('santa-hat'));
  check(!crew.pieceExpired('santa-hat', CUTOFF - 1000), 'clock 1s before cutoff: santa-hat not expired');
  check(crew.pieceExpired('santa-hat', CUTOFF), 'clock exactly at cutoff: santa-hat expired');
  check(crew.pieceExpired('santa-hat', CUTOFF + 1000), 'clock 1s after cutoff: santa-hat expired');
  check(crew.activeWardrobe(CUTOFF - 1).some((p) => p.id === 'santa-hat'), 'clock before: wardrobe lists santa-hat');
  check(!crew.activeWardrobe(CUTOFF).some((p) => p.id === 'santa-hat'), 'clock at cutoff: wardrobe drops santa-hat');
  check(crew.activeWardrobe(CUTOFF).length === crew.crewConfig().wardrobe.length - 1, 'clock after: only santa-hat removed');
  check(!crew.pieceUnlocked({ id: 'santa-hat', grantOnly: true }, 15, ['santa-hat']) === crew.pieceExpired('santa-hat'), 'pieceUnlocked follows expiry');
  const f = { top: 'skate-tee', outer: null, legs: 'barrel-jeans', head: 'santa-hat' };
  check(crew.stripExpiredFromFit({ ...f }, CUTOFF - 1) === false, 'clock before: saved fit untouched');
  const g = { ...f };
  check(crew.stripExpiredFromFit(g, CUTOFF) === true && g.head === null && g.top === 'skate-tee', 'clock after: saved fit head -> null, rest kept', g);
  check(!crew.pieceExpired('barrel-jeans', CUTOFF + 1e12), 'other pieces never expire');
  process.env.SANTA_HAT_EXPIRES_AT = 'never';
  check(crew.pieceExpiry('santa-hat') === null, 'override never: no expiry');
  process.env.SANTA_HAT_EXPIRES_AT = '2030-01-01T00:00:00Z';
  check(crew.pieceExpiry('santa-hat') === Date.parse('2030-01-01T00:00:00Z'), 'override moves the cutoff');
  delete process.env.SANTA_HAT_EXPIRES_AT;
  process.env.CREW_ITEM_EXPIRY = '{"santa-hat":"never"}';
  check(crew.pieceExpiry('santa-hat') === null, 'CREW_ITEM_EXPIRY override');
  delete process.env.CREW_ITEM_EXPIRY;
  const until = crew.msUntilNextExpiry(CUTOFF - 90_000);
  check(until === 90_000, 'msUntilNextExpiry 90s before cutoff', until);
  check(crew.msUntilNextExpiry(CUTOFF) === null, 'msUntilNextExpiry after cutoff: none');
  const cfgHat = crew.crewConfig().wardrobe.find((p) => p.id === 'santa-hat');
  check(cfgHat?.expiresAt === '2026-12-27T00:00:00Z', 'crew-config.json carries expiresAt', cfgHat);
}

/* 1. BEFORE the cutoff (override in the future) */
{
  const s = await startServer({ SANTA_HAT_EXPIRES_AT: new Date(Date.now() + 120_000).toISOString() });
  let r = await s.call('GET', '/api/crew/config');
  const hat = (r.body?.wardrobe || []).find((p) => p.id === 'santa-hat');
  check(hat && hat.expiresAt, 'before: /api/crew/config lists santa-hat (with expiresAt)', hat);
  r = await s.call('GET', '/avatar/manifest.json');
  check(hasHat(r.body), 'before: manifest has santa-hat');
  const cc = r.headers.get('cache-control') || '';
  const ma = Number((cc.match(/max-age=(\d+)/) || [])[1]);
  check(ma > 0 && ma <= 120 && /must-revalidate/.test(cc), 'before: manifest max-age capped to time left before cutoff (<=120s)', cc);
  // Owned tab grants are only loaded from the Sheet; without it, seed ownership by writing the owned map through the module is not possible
  // across processes, so ownership is checked via the saved fit (validFit keeps a granted hat only when owned). The grant is simulated below.
  await s.stop();
}

/* 1b. BEFORE: cache header unchanged when the cutoff is far away (real default, today is before 27 Dec) */
if (Date.now() < CUTOFF - 300_000) {
  const s = await startServer({ SANTA_HAT_EXPIRES_AT: undefined });
  const r = await s.call('GET', '/avatar/manifest.json');
  check(hasHat(r.body) && /max-age=300/.test(r.headers.get('cache-control') || ''), 'before (real clock): manifest has santa-hat, max-age=300', r.headers.get('cache-control'));
  await s.stop();
}

/* 2. AFTER the cutoff (override in the past) */
{
  const s = await startServer({ SANTA_HAT_EXPIRES_AT: '2000-01-01T00:00:00Z' });
  // boot sweep
  await new Promise((r) => setTimeout(r, 300));
  check(savedFit(s.dir, OWNER)?.head === null, 'after: boot sweep cleans saved head in accounts.json (OWNER)', savedFit(s.dir, OWNER));
  check(savedFit(s.dir, OWNER_B)?.head === null && savedFit(s.dir, OWNER_B)?.legs === 'barrel-jeans', 'after: boot sweep cleans OWNER_B, keeps other slots', savedFit(s.dir, OWNER_B));

  let r = await s.call('GET', '/api/crew/config');
  check(r.status === 200 && !(r.body?.wardrobe || []).some((p) => p.id === 'santa-hat'), 'after: /api/crew/config has no santa-hat');
  check((r.body?.wardrobe || []).length === 23, 'after: other 23 wardrobe pieces still listed', (r.body?.wardrobe || []).length);
  r = await s.call('GET', '/avatar/manifest.json');
  check(r.body?.live === true && !hasHat(r.body), 'after: manifest has no santa-hat (pieces + male/female bases)');
  check(Object.keys(r.body?.bases?.male?.pieces || {}).length === 23, 'after: manifest keeps the other pieces');
  check(/max-age=300/.test(r.headers.get('cache-control') || ''), 'after: manifest cache back to max-age=300', r.headers.get('cache-control'));
  check(Array.isArray(r.body?.layers) && r.body.layers.join(',') === 'lower,upper,head', 'after: manifest layers unchanged (head layer stays)');

  r = await s.call('GET', '/api/crew', { as: OWNER });
  check(r.status === 200 && r.body?.fit?.head === null && !r.body.owned.includes('santa-hat'), 'after: GET /api/crew head null', r.body?.fit);
  r = await s.call('PUT', '/api/crew', { as: OWNER, json: { fit: { top: 'skate-tee', outer: null, legs: 'barrel-jeans', head: 'santa-hat' } } });
  check(r.status === 200 && r.body?.fit?.head === null, 'after: PUT equip santa-hat ignored cleanly (200, head null)', { status: r.status, fit: r.body?.fit });
  r = await s.call('PUT', '/api/crew', { as: OWNER, json: { fit: { top: 'rckls-tee', outer: null, legs: 'barrel-jeans' } } });
  check(r.status === 200 && r.body?.fit?.top === 'rckls-tee' && r.body?.fit?.head === null, 'after: old client PUT without head key still works, head null', r.body?.fit);
  check(savedFit(s.dir, OWNER)?.head === null, 'after: saved fit stays clean after writes', savedFit(s.dir, OWNER));

  r = await s.call('GET', '/api/social/me', { as: OWNER_B });
  check(r.status === 200 && r.body?.fit && r.body.fit.head === null, 'after: social look (/api/social/me) head null', { status: r.status, fit: r.body?.fit });
  await s.stop();
}

/* 2b. Server running across the cutoff: expiry 4s ahead. Before: hat served + saved. After: responses
       drop it and the periodic sweep (every 60s) cleans accounts.json without any request for OWNER_B. */
{
  const at = Date.now() + 4000;
  const s = await startServer({ SANTA_HAT_EXPIRES_AT: new Date(at).toISOString() });
  let r = await s.call('GET', '/avatar/manifest.json');
  const ma = Number(((r.headers.get('cache-control') || '').match(/max-age=(\d+)/) || [])[1]);
  check(hasHat(r.body) && ma <= 4, 'crossing: before cutoff manifest has santa-hat, max-age <= 4s', { ma });
  r = await s.call('GET', '/api/crew', { as: OWNER });
  check(savedFit(s.dir, OWNER_B)?.head === 'santa-hat', 'crossing: before cutoff saved hat kept', savedFit(s.dir, OWNER_B));
  await new Promise((res) => setTimeout(res, Math.max(0, at - Date.now()) + 500));
  r = await s.call('GET', '/avatar/manifest.json');
  check(!hasHat(r.body), 'crossing: after cutoff manifest drops santa-hat without restart');
  r = await s.call('GET', '/api/crew/config');
  check(!(r.body?.wardrobe || []).some((p) => p.id === 'santa-hat'), 'crossing: after cutoff config drops santa-hat');
  r = await s.call('GET', '/api/social/me', { as: OWNER_B });
  check(r.status === 200 && r.body?.fit?.head === null, 'crossing: social look drops the hat right after cutoff', r.body?.fit);
  // social read cleans in memory; the sweep persists it within 60s
  await new Promise((res) => setTimeout(res, 61_000));
  check(savedFit(s.dir, OWNER_B)?.head === null, 'crossing: periodic sweep persists head null in accounts.json', savedFit(s.dir, OWNER_B));
  await s.stop();
}

/* 3. AFTER, saved state written back to disk by a request when the sweep hasn't run: simulate by
      checking PUT response saved state (done above) and composite. */
{
  const avatar = await import(new URL('../server/avatar.mjs', import.meta.url));
  const crew = await import(new URL('../server/crew.mjs', import.meta.url));
  const fit = { top: 'skate-tee', outer: 'seasoned-hoodie', legs: 'barrel-jeans' };
  process.env.SANTA_HAT_EXPIRES_AT = '2000-01-01T00:00:00Z';
  for (const b of ['male', 'female']) {
    const a = await sharp(await avatar.compositeAvatar(b, { ...fit, head: null })).ensureAlpha().raw().toBuffer();
    const c = await sharp(await avatar.compositeAvatar(b, { ...fit, head: 'santa-hat' })).ensureAlpha().raw().toBuffer();
    check(a.equals(c), 'after: ' + b + ' composite with head santa-hat draws no hat');
  }
  const man = avatar.avatarManifest('https://example.test', crew.activeWardrobe());
  check(!hasHat(man), 'after: avatarManifest() drops santa-hat');
  delete process.env.SANTA_HAT_EXPIRES_AT;
}

/* 4. AFTER but Owned tab still grants: owned list filters (in-process, sheet injected) */
{
  const crew = await import(new URL('../server/crew.mjs', import.meta.url));
  crew.setOwnedSheet({ [OWNER]: ['SANTA HAT', 'BARREL JEANS'] });
  check(crew.ownedFor(OWNER).includes('santa-hat'), 'before: Owned-tab grant counts');
  process.env.SANTA_HAT_EXPIRES_AT = '2000-01-01T00:00:00Z';
  const owned = crew.ownedFor(OWNER);
  check(!owned.includes('santa-hat') && owned.includes('barrel-jeans'), 'after: Owned-tab grant no longer counts as owned', owned);
  check(crew.validFit({ top: 'skate-tee', legs: 'barrel-jeans', head: 'santa-hat' }, 8000, ['santa-hat']).head === null, 'after: validFit drops santa-hat even if owned passed in');
  delete process.env.SANTA_HAT_EXPIRES_AT;
}

console.log('\nsanta-hat-cutoff-check: ' + passes + ' passed, ' + failures + ' failed');
process.exit(failures ? 1 : 0);
