// Checks the optional avatar slot "head" (SANTA HAT, grant-only) end to end on a local server.
//   node scripts/santa-hat-check.mjs
// Covers: config + manifest expose santa-hat (slot head, layer head, 1x/2x + icon), grant-only is
// never unlocked by level, Owned-tab grants by name "SANTA HAT" or id, PUT equip / unequip (head: null),
// not-owned equip is dropped, wrong-slot ids rejected, older clients (app 1.0.4, current /crew page)
// that PUT {top,outer,legs} without a head key keep the saved hat, and the server composite draws
// lower, upper, then head (head null = no hat) for male and female.
import { createHmac } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataDir = mkdtempSync(path.join(tmpdir(), 'rr-santa-hat-'));
const SECRET = 'test-auth-secret-santa-hat';
process.env.DATA_DIR = dataDir;
process.env.HOST = '127.0.0.1';
process.env.AUTH_SECRET = SECRET;
process.env.AVATAR_ART_LIVE = '1';
for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_DRIVE_FOLDER_ID', 'XP_SHEET_ID', 'CREW_RESET_ID', 'CREW_CODES', 'CREW_CODES_LOADED', 'PIN_SETUP_LIVE']) delete process.env[key];

let passes = 0;
let failures = 0;
function check(cond, label, extra) {
  if (cond) { passes += 1; console.log('ok   ' + label); }
  else { failures += 1; console.log('FAIL ' + label + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 400) : '')); }
}
const port = await new Promise((resolve, reject) => {
  const probe = createNetServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});
process.env.PORT = String(port);
const base = 'http://127.0.0.1:' + port;
const sharp = createRequire(import.meta.url)('sharp');

function token(email) {
  const body = Buffer.from(JSON.stringify({ email, exp: Date.now() + 86400000 })).toString('base64url');
  return body + '.' + createHmac('sha256', SECRET).update(body).digest('base64url');
}
async function call(method, pathname, { as, json } = {}) {
  const headers = {};
  if (as) headers.Authorization = 'Bearer ' + token(as);
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + pathname, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  const buf = Buffer.from(await res.arrayBuffer());
  let body = null;
  try { body = JSON.parse(buf.toString('utf8')); } catch { body = null; }
  return { status: res.status, body, buf };
}

const OWNER = 'owner@example.com';      // granted by name, as the Owned tab stores it
const OWNER_ID = 'owner-id@example.com'; // granted by id
const OTHER = 'other@example.com';       // no grant
writeFileSync(path.join(dataDir, 'xp-ledger.json'), JSON.stringify({ emails: { [OWNER]: { xp: 8000 }, [OWNER_ID]: { xp: 0 }, [OTHER]: { xp: 8000 } } }));

const crew = await import(new URL('../server/crew.mjs', import.meta.url));
// Owned tab rows: email | item_name | order_id | purchased_at -> map email -> [names]
crew.setOwnedSheet({ [OWNER]: ['SANTA HAT'], [OWNER_ID]: ['santa-hat'] });

const avatar = await import(new URL('../server/avatar.mjs', import.meta.url));
await import(new URL('../server/serve.mjs', import.meta.url));
for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/api/health')).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }

/* config + manifest */
const cfg = await call('GET', '/api/crew/config');
const hat = (cfg.body?.wardrobe || []).find((p) => p.id === 'santa-hat');
check(hat && hat.slot === 'head' && hat.level === null && hat.grantOnly === true && hat.name === 'SANTA HAT', 'config: santa-hat slot head, level null, grantOnly', hat);
check(cfg.body?.starterFit?.head === null, 'config: starterFit.head null', cfg.body?.starterFit);
const man = await call('GET', '/avatar/manifest.json');
check(man.body?.live === true, 'manifest live');
check(man.body?.pieces?.['santa-hat']?.slot === 'head' && man.body?.pieces?.['santa-hat']?.layer === 'head', 'manifest: pieces.santa-hat slot/layer head', man.body?.pieces?.['santa-hat']);
check(Array.isArray(man.body?.layers) && man.body.layers.join(',') === 'lower,upper,head', 'manifest: layers lower,upper,head');
for (const b of ['male', 'female']) {
  const row = man.body?.bases?.[b]?.pieces?.['santa-hat'];
  check(row?.layer === 'head' && /\/avatar\/[^/]+\/head-santa-hat\.png/.test(row?.url || '') && /\/2x\/head-santa-hat\.png/.test(row?.url2x || ''), 'manifest: ' + b + ' santa-hat url + url2x', row);
  for (const u of [row?.url, row?.url2x, man.body?.pieces?.['santa-hat']?.icon]) {
    const img = await call('GET', new URL(u).pathname);
    const meta = img.status === 200 ? await sharp(img.buf).metadata() : {};
    const want = u.includes('/2x/') ? [1080, 1440] : u.includes('/icons/') ? [256, 256] : [540, 720];
    check(img.status === 200 && meta.width === want[0] && meta.height === want[1] && meta.hasAlpha, 'asset ' + new URL(u).pathname + ' ' + want.join('x') + ' RGBA', { status: img.status, w: meta.width, h: meta.height });
  }
}

/* owned logic */
check(crew.ownedFor(OWNER).includes('santa-hat'), 'owned: Owned-tab name SANTA HAT maps to santa-hat');
check(crew.ownedFor(OWNER_ID).includes('santa-hat'), 'owned: Owned-tab id santa-hat maps to santa-hat');
check(!crew.ownedFor(OTHER).includes('santa-hat'), 'owned: no grant -> not owned');
check(crew.validFit({ head: 'santa-hat' }, 8000, []).head === null, 'grant-only: level 15 without grant cannot wear it');
check(crew.validFit({ head: 'santa-hat' }, 0, ['santa-hat']).head === 'santa-hat', 'grant-only: granted level 1 can wear it');
check(crew.validFit({ head: 'skate-tee' }, 8000, ['santa-hat']).head === null, 'head slot rejects a non-head piece');
check(crew.validFit({ top: 'santa-hat' }, 8000, ['santa-hat']).top === 'skate-tee', 'top slot rejects santa-hat (falls back to starter)');

/* API */
let r = await call('GET', '/api/crew', { as: OWNER });
check(r.status === 200 && r.body?.fit && r.body.fit.head === null && r.body.owned.includes('santa-hat'), 'GET /api/crew: owner sees head null + santa-hat owned', r.body?.fit);
// OWNER_ID's very first crew call is this PUT (no GET before), which must still save.
r = await call('PUT', '/api/crew', { as: OWNER, json: { fit: { top: 'skate-tee', outer: null, legs: 'barrel-jeans', head: 'santa-hat' } } });
check(r.status === 200 && r.body?.fit?.head === 'santa-hat', 'PUT equip head santa-hat (owner)', r.body?.fit);
r = await call('GET', '/api/crew', { as: OWNER });
check(r.body?.fit?.head === 'santa-hat', 'GET after equip keeps head', r.body?.fit);

// Older client (1.0.4 app / current /crew page): fit without a head key, changing the top.
r = await call('PUT', '/api/crew', { as: OWNER, json: { fit: { top: 'rckls-tee', outer: null, legs: 'barrel-jeans' } } });
check(r.status === 200 && r.body?.fit?.top === 'rckls-tee' && r.body?.fit?.head === 'santa-hat', 'old client PUT without head key keeps the hat', r.body?.fit);
r = await call('PUT', '/api/crew', { as: OWNER, json: { ack: { level: 1 } } });
check(r.body?.fit?.head === 'santa-hat', 'PUT without fit keeps the hat', r.body?.fit);

r = await call('PUT', '/api/crew', { as: OWNER, json: { fit: { top: 'rckls-tee', outer: null, legs: 'barrel-jeans', head: null } } });
check(r.status === 200 && r.body?.fit?.head === null, 'PUT head null unequips', r.body?.fit);
r = await call('GET', '/api/crew', { as: OWNER });
check(r.body?.fit?.head === null, 'GET after unequip: head null', r.body?.fit);
r = await call('PUT', '/api/crew', { as: OWNER, json: { fit: { top: 'rckls-tee', outer: null, legs: 'barrel-jeans', head: 'santa-hat' } } });
check(r.body?.fit?.head === 'santa-hat', 're-equip after unequip', r.body?.fit);

r = await call('PUT', '/api/crew', { as: OTHER, json: { fit: { top: 'skate-tee', outer: null, legs: 'barrel-jeans', head: 'santa-hat' } } });
check(r.status === 200 && r.body?.fit?.head === null && !r.body.owned.includes('santa-hat'), 'not owned: equip is rejected (dropped)', r.body?.fit);
r = await call('PUT', '/api/crew', { as: OWNER_ID, json: { fit: { top: 'skate-tee', outer: null, legs: 'barrel-jeans', head: 'santa-hat' } } });
check(r.body?.fit?.head === 'santa-hat', 'id-granted owner can equip', r.body?.fit);
r = await call('PUT', '/api/crew', { json: { fit: { head: 'santa-hat' } } });
check(r.status === 401, 'no session -> 401');

// Grant removed (e.g. Owned row deleted): read clamps the hat off.
crew.setOwnedSheet({ [OWNER_ID]: ['santa-hat'] });
await new Promise((res) => setTimeout(res, 61000));
r = await call('GET', '/api/crew', { as: OWNER });
check(r.body?.fit?.head === null, 'grant removed: saved hat is removed on read', r.body?.fit);

/* composite */
async function raw(buf) { return sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true }); }
for (const b of ['male', 'female']) {
  const fit = { top: 'skate-tee', outer: 'seasoned-hoodie', legs: 'barrel-jeans' };
  const noHat = await avatar.compositeAvatar(b, { ...fit, head: null });
  const undef = await avatar.compositeAvatar(b, fit);
  const withHat = await avatar.compositeAvatar(b, { ...fit, head: 'santa-hat' });
  const wrong = await avatar.compositeAvatar(b, { ...fit, head: 'skate-tee' });
  const a = await raw(noHat), c = await raw(withHat), u = await raw(undef), w = await raw(wrong);
  check(a.info.width === 1080 && a.info.height === 1440, b + ': composite 1080x1440');
  check(a.data.equals(u.data) && a.data.equals(w.data), b + ': head null / missing / non-head id = no hat');
  let diff = 0, diffLower = 0;
  for (let y = 0; y < 1440; y++) for (let x = 0; x < 1080; x++) {
    const i = (y * 1080 + x) * 4;
    if (a.data[i] !== c.data[i] || a.data[i + 1] !== c.data[i + 1] || a.data[i + 2] !== c.data[i + 2] || a.data[i + 3] !== c.data[i + 3]) { diff++; if (y > 300) diffLower++; }
  }
  check(diff > 1000 && diffLower === 0, b + ': hat changes only the head area (drawn on top)', { diff, diffLower });
  const one = await sharp(await avatar.compositeAvatar(b, { ...fit, head: 'santa-hat' }, { scale: 1 })).metadata();
  check(one.width === 540 && one.height === 720, b + ': 1x composite 540x720');
}

console.log('\nsanta-hat-check: ' + passes + ' passed, ' + failures + ' failed');
process.exit(failures ? 1 : 0);
