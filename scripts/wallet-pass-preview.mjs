// Local preview only: composite iOS-like Wallet pass fronts from the live strip renderer.
// Does not mint, push, or deploy a pass.
//   node scripts/wallet-pass-preview.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { renderStrips } from '../server/wallet/strip.mjs';

const require = createRequire(import.meta.url);
const qrcode = require('qrcode-generator');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = '/workspace/rr-badges-mockups';
const tmpDir = '/tmp/wallet-pass-v2-preview';
mkdirSync(tmpDir, { recursive: true });

const b64 = (buf, mime = 'image/png') => `data:${mime};base64,${Buffer.from(buf).toString('base64')}`;
const logo = b64(readFileSync(path.join(root, 'server/wallet/logo@3x.png')));

const previews = [
  {
    id: 'fresher-i',
    file: '19-wallet-pass-v2-fresher-i.png',
    caption: 'PREVIEW · NOT PUSHED TO THE LIVE PASS · FRESHER I · LEVEL 1 · 0 XP · NO HANDLE · 5% AT 1,000 XP',
    snap: { rank: 'FRESHER I', level: 1, xp: 0, levelXp: 0, nextXp: 250, merch: 0, handle: null },
    fields: {
      level: { label: 'LEVEL', value: '1' },
      secondary: [
        { label: 'XP', value: '0' },
        { label: 'TO LEVEL 2', value: '250 XP', right: true },
      ],
      auxiliary: [
        { label: 'HANDLE', value: 'SET YOUR CREW HANDLE' },
        { label: 'DISCOUNT', value: '5% AT 1,000 XP', right: true },
      ],
    },
  },
  {
    id: 'regular-i',
    file: '19-wallet-pass-v2-regular-i.png',
    caption: 'PREVIEW · NOT PUSHED TO THE LIVE PASS · RECKLESS REGULAR I · LEVEL 7 · 2,140 XP · @RAVE_KID · 10% OFF',
    snap: { rank: 'RECKLESS REGULAR I', level: 7, xp: 2140, levelXp: 2000, nextXp: 2250, merch: 10, handle: 'RAVE_KID' },
    fields: {
      level: { label: 'LEVEL', value: '7' },
      secondary: [
        { label: 'XP', value: '2,140' },
        { label: 'TO LEVEL 8', value: '110 XP', right: true },
      ],
      auxiliary: [
        { label: 'HANDLE', value: '@RAVE_KID' },
        { label: 'DISCOUNT', value: '10% OFF', right: true },
      ],
    },
  },
];

function qrSvg(message) {
  const qr = qrcode(0, 'M');
  qr.addData(message);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true }).replace('<svg ', '<svg fill="#000" ');
}

function field(f) {
  return `<div class="f" style="text-align:${f.right ? 'right' : 'left'}"><div class="l">${f.label}</div><div class="v">${f.value}</div></div>`;
}

function htmlFor(preview, stripDataUri) {
  const qr = preview.snap.handle
    ? `<div class="qr"><div class="qrbox">${qrSvg(`recklessraves://profile/${preview.snap.handle}`)}</div><div class="alt">@${preview.snap.handle}</div></div>`
    : `<div class="noqr"></div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face{font-family:Inter;src:url('file:///usr/share/fonts/truetype/sand-box/google/Inter/Inter-VariableFont_opsz,wght.ttf')}
*{box-sizing:border-box;margin:0;padding:0}
body{width:430px;height:932px;background:#1c1c1e;font-family:Inter,-apple-system,sans-serif;color:#fff;display:flex;flex-direction:column;align-items:center;overflow:hidden}
.top{width:100%;padding:58px 22px 18px;display:flex;justify-content:space-between;align-items:center;color:#0a84ff;font-size:17px;font-weight:400}
.top b{color:#fff;font-size:17px;font-weight:600}
.card{width:386px;background:#000;border-radius:14px;overflow:hidden;box-shadow:0 0 0 1px #2c2c2e,0 18px 40px rgba(0,0,0,.6)}
.hd{display:flex;align-items:center;justify-content:space-between;padding:12px 14px 10px;min-height:62px}
.logo{display:flex;align-items:center;gap:9px}
.logo img{height:36px}
.logo span{font-size:17px;font-weight:600;letter-spacing:.02em}
.hf .l{font-size:10px;font-weight:600;letter-spacing:.06em;text-align:right;color:#a0a0a0}
.hf .v{font-size:22px;font-weight:500;text-align:right;line-height:1;color:#fff}
.strip{display:block;width:100%;height:148px;background:#000}
.strip img{width:100%;height:100%;display:block;object-fit:fill}
.row{display:flex;justify-content:space-between;padding:12px 14px 0;gap:12px}
.f{flex:1;min-width:0}
.f .l{font-size:10px;font-weight:600;letter-spacing:.06em;color:#a0a0a0}
.f .v{font-size:19px;font-weight:400;margin-top:2px;color:#fff;overflow:hidden;line-height:1.15}
.qr{display:flex;flex-direction:column;align-items:center;padding:26px 0 22px}
.qrbox{background:#fff;border-radius:8px;padding:10px;width:150px;height:150px}
.qrbox svg{width:130px;height:130px;display:block}
.alt{color:#fff;font-size:12px;margin-top:8px;letter-spacing:.04em}
.noqr{height:24px}
.cap{margin-top:22px;width:386px;color:#8e8e93;font-size:11px;line-height:1.5;text-align:center;letter-spacing:.04em}
</style></head><body>
<div class="top"><span>Done</span><b>RECKLESS CREW</b><span>•••</span></div>
<div class="card">
 <div class="hd"><div class="logo"><img src="${logo}" alt=""><span>RECKLESS CREW</span></div><div class="hf"><div class="l">${preview.fields.level.label}</div><div class="v">${preview.fields.level.value}</div></div></div>
 <div class="strip"><img src="${stripDataUri}" alt=""></div>
 <div class="row">${preview.fields.secondary.map(field).join('')}</div>
 <div class="row">${preview.fields.auxiliary.map(field).join('')}</div>
 ${qr}
</div>
<div class="cap">${preview.caption}</div>
</body></html>`;
}

function shot(htmlPath, pngPath) {
  execFileSync('google-chrome', [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-sandbox',
    '--force-device-scale-factor=2',
    '--window-size=430,932',
    `--screenshot=${pngPath}`,
    `file://${htmlPath}`,
  ], { stdio: 'pipe' });
}

const paths = [];
for (const preview of previews) {
  const strips = await renderStrips(preview.snap);
  const strip3 = path.join(outDir, `19-wallet-pass-v2-${preview.id}-strip.png`);
  writeFileSync(strip3, strips['strip@3x.png']);
  const htmlPath = path.join(tmpDir, `${preview.id}.html`);
  writeFileSync(htmlPath, htmlFor(preview, b64(strips['strip@3x.png'])));
  const pngPath = path.join(outDir, preview.file);
  shot(htmlPath, pngPath);
  paths.push(pngPath, strip3);
  console.log('wrote', pngPath);
}
console.log(paths.join('\n'));
