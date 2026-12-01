// Per-fan storeCard strip: bold Unbounded rank + chunky square XP bar, in the /crew page
// typography. Apple allots 375 x 144 points for a storeCard strip (not the 375 x 123
// used on generic passes). @1x / @2x / @3x PNGs are rasterised from one SVG. Bundled
// Unbounded 900 and IBM Plex Mono are referenced via @font-face and a fontconfig file,
// so Render does not need those faces installed system-wide.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import opentype from 'opentype.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FONT_DIR = path.join(here, 'fonts');
const FONT_UNBOUNDED = path.join(FONT_DIR, 'Unbounded_900Black.ttf');
const FONT_MONO = path.join(FONT_DIR, 'IBMPlexMono-Medium.ttf');

const fontConfigPath = path.join(os.tmpdir(), 'rr-wallet-fonts.conf');
writeFileSync(
  fontConfigPath,
  `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
  <dir>${FONT_DIR}</dir>
</fontconfig>
`,
);
if (!process.env.FONTCONFIG_FILE) process.env.FONTCONFIG_FILE = fontConfigPath;

const require = createRequire(import.meta.url);
const sharp = require('sharp');

export const STRIP_WIDTH = 375;
export const STRIP_HEIGHT = 144;

const PAD_X = 16;
const PAD_TOP = 14;
const PAD_BOTTOM = 14;
const BAR_H = 24;
const LABEL_SIZE = 8;
const LABEL_TRACK = 0.08;
const LABEL_GAP = 8;
const RANK_TRACK = -0.03;
const RANK_LINE = 0.95;
const RANK_MAX_ONE = 44;
const RANK_MIN_ONE = 28;
const RANK_MAX_TWO = 32;
const RANK_MIN_TWO = 22;
const MUTED = '#A0A0A0';
const HAIRLINE = '#FFFFFF55';
const BAR_STROKE = 1.5;

const loadFont = (file) => {
  const buf = readFileSync(path.join(FONT_DIR, file));
  return opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
};

const display = loadFont('Unbounded_900Black.ttf');
const mono = loadFont('IBMPlexMono-Medium.ttf');

const capEm = (font) => (font.tables.os2?.sCapHeight || font.ascender * 0.75) / font.unitsPerEm;

const fmt = (n) => Math.max(0, Math.floor(Number(n) || 0)).toLocaleString('en-GB');

export function stripProgress(snap) {
  return snap.nextXp === null ? 1 : Math.min(1, Math.max(0, (snap.xp - snap.levelXp) / Math.max(1, snap.nextXp - snap.levelXp)));
}

export function stripKey(snap) {
  return [snap.rank, snap.level, snap.xp, snap.nextXp, snap.merch || 0, Math.round(stripProgress(snap) * 200)].join('|');
}

function advance(font, text, size, trackingEm) {
  const tracking = trackingEm * size;
  const chars = [...String(text)];
  let width = 0;
  let prev = null;
  for (let i = 0; i < chars.length; i += 1) {
    const glyph = font.charToGlyph(chars[i]);
    if (prev) width += font.getKerningValue(prev, glyph) * (size / font.unitsPerEm);
    width += glyph.advanceWidth * (size / font.unitsPerEm);
    if (i < chars.length - 1) width += tracking;
    prev = glyph;
  }
  return width;
}

function escapeText(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function svgText(family, weight, text, x, baseline, size, trackingEm, fill, anchor = 'start') {
  const spacing = trackingEm * size;
  const anchorAttr = anchor === 'end' ? ' text-anchor="end"' : '';
  return `<text x="${x.toFixed(2)}" y="${baseline.toFixed(2)}" fill="${fill}" font-family="${family}" font-weight="${weight}" font-size="${size}" letter-spacing="${spacing.toFixed(3)}"${anchorAttr}>${escapeText(text)}</text>`;
}

function fitSize(font, text, maxWidth, hi, lo, trackingEm) {
  for (let size = hi; size >= lo; size -= 1) {
    if (advance(font, text, size, trackingEm) <= maxWidth) return size;
  }
  return lo;
}

function layoutRank(rank, maxWidth) {
  const name = String(rank || 'FRESHER I').toUpperCase();
  const one = fitSize(display, name, maxWidth, RANK_MAX_ONE, RANK_MIN_TWO, RANK_TRACK);
  if (one >= RANK_MIN_ONE || !name.includes(' ')) return { lines: [name], size: one };
  const split = name.indexOf(' ');
  const lines = [name.slice(0, split), name.slice(split + 1)];
  const size = Math.min(
    fitSize(display, lines[0], maxWidth, RANK_MAX_TWO, RANK_MIN_TWO, RANK_TRACK),
    fitSize(display, lines[1], maxWidth, RANK_MAX_TWO, RANK_MIN_TWO, RANK_TRACK),
  );
  return { lines, size };
}

function kicker(snap) {
  if (snap.nextXp === null) return 'MAX LEVEL';
  const left = Math.max(0, snap.nextXp - snap.xp);
  return `${fmt(left)} XP UNTIL NEXT LEVEL`;
}

function discountLine(snap) {
  const merch = Number(snap.merch) || 0;
  return merch > 0 ? `${merch}% CREW DISCOUNT` : null;
}

/** SVG of the strip in 375 x 144 point space. */
export function stripSvg(snap) {
  const progress = stripProgress(snap);
  const barY = STRIP_HEIGHT - PAD_BOTTOM - BAR_H;
  const barW = STRIP_WIDTH - 2 * PAD_X;
  const maxRankW = barW;
  const perk = discountLine(snap);
  const rankTop = PAD_TOP + LABEL_SIZE + LABEL_GAP;
  const perkGap = 6;
  const perkSpace = perk ? perkGap + LABEL_SIZE : 0;
  const rankMaxH = barY - 8 - perkSpace - rankTop;
  let rank = layoutRank(snap.rank, maxRankW);
  const rankHeight = (lines, size) => (lines.length - 1) * size * RANK_LINE + capEm(display) * size;
  while (rank.size > RANK_MIN_TWO && rankHeight(rank.lines, rank.size) > rankMaxH) rank = { ...rank, size: rank.size - 1 };
  const labelY = PAD_TOP + capEm(mono) * LABEL_SIZE;
  const parts = [];

  parts.push(svgText('IBM Plex Mono', 500, 'CREW RANK', PAD_X, labelY, LABEL_SIZE, LABEL_TRACK, MUTED));
  parts.push(svgText('IBM Plex Mono', 500, kicker(snap), STRIP_WIDTH - PAD_X, labelY, LABEL_SIZE, LABEL_TRACK, MUTED, 'end'));

  rank.lines.forEach((line, i) => {
    const baseline = rankTop + i * rank.size * RANK_LINE + capEm(display) * rank.size;
    parts.push(svgText('Unbounded', 900, line, PAD_X, baseline, rank.size, RANK_TRACK, '#fff'));
  });
  if (perk) {
    const lastBase = rankTop + (rank.lines.length - 1) * rank.size * RANK_LINE + capEm(display) * rank.size;
    const perkY = lastBase + perkGap + capEm(mono) * LABEL_SIZE;
    parts.push(svgText('IBM Plex Mono', 500, perk, PAD_X, perkY, LABEL_SIZE, LABEL_TRACK, '#fff'));
  }

  // Chunky square track + solid white fill. No ticks, no rounded ends.
  parts.push(
    `<rect x="${PAD_X}" y="${barY}" width="${barW}" height="${BAR_H}" fill="none" stroke="${HAIRLINE}" stroke-width="${BAR_STROKE}" shape-rendering="crispEdges"/>`,
  );
  const innerX = PAD_X + BAR_STROKE;
  const innerY = barY + BAR_STROKE;
  const innerH = BAR_H - 2 * BAR_STROKE;
  const innerMax = barW - 2 * BAR_STROKE;
  const fillW = Math.round(innerMax * progress * 100) / 100;
  if (fillW > 0) {
    parts.push(
      `<rect x="${innerX}" y="${innerY}" width="${fillW}" height="${innerH}" fill="#fff" shape-rendering="crispEdges"/>`,
    );
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${STRIP_WIDTH}" height="${STRIP_HEIGHT}" viewBox="0 0 ${STRIP_WIDTH} ${STRIP_HEIGHT}">
<defs>
  <style>
    @font-face { font-family: 'Unbounded'; font-weight: 900; font-style: normal; src: url('file://${FONT_UNBOUNDED}'); }
    @font-face { font-family: 'IBM Plex Mono'; font-weight: 500; font-style: normal; src: url('file://${FONT_MONO}'); }
  </style>
</defs>
<rect width="${STRIP_WIDTH}" height="${STRIP_HEIGHT}" fill="#000"/>
${parts.join('\n')}
</svg>`;
}

/** { 'strip.png', 'strip@2x.png', 'strip@3x.png' } PNG buffers for one fan snapshot. */
export async function renderStrips(snap) {
  const svg = Buffer.from(stripSvg(snap));
  const out = {};
  for (const [scale, name] of [[1, 'strip.png'], [2, 'strip@2x.png'], [3, 'strip@3x.png']]) {
    out[name] = await sharp(svg, { density: 72 * scale })
      .resize(STRIP_WIDTH * scale, STRIP_HEIGHT * scale)
      .png()
      .toBuffer();
  }
  return out;
}
