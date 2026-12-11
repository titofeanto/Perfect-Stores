// LOGBOOK SBA logo, brand kit biru 2026 (app SBA COTC / Perfect-Stores)
// Tanda: rak toko, dua baris barang, satu slot kosong. Digambar di kisi 100 x 100.
import opentype from 'opentype.js';
import { writeFileSync, mkdirSync } from 'node:fs';

const FD = 'node_modules/@fontsource/';
const sans = opentype.loadSync(FD + 'plus-jakarta-sans/files/plus-jakarta-sans-latin-700-normal.woff');
const mono = opentype.loadSync(FD + 'geist-mono/files/geist-mono-latin-500-normal.woff');

const C = { blue: '#0A5CD6', blueLt: '#4D8DF0', navy: '#0B1B3A', ink: '#111827', light: '#F5F7FA', onDark: '#F3F4F6', mute: '#6B7280', muteD: '#A3ABB8' };

// ---- tanda, kisi 100 x 100 ----
// baris 1: tiga barang penuh. Baris 2: barang, slot kosong (garis luar), barang. Dua papan rak.
const W = 24, H = 30, R = 6, X = [4, 38, 72];
const items = [
  ...X.map(x => [x, 8]),
  [X[0], 58], [X[2], 58],
].map(([x, y]) => `M${x + R} ${y}H${x + W - R}A${R} ${R} 0 0 1 ${x + W} ${y + R}V${y + H - R}A${R} ${R} 0 0 1 ${x + W - R} ${y + H}H${x + R}A${R} ${R} 0 0 1 ${x} ${y + H - R}V${y + R}A${R} ${R} 0 0 1 ${x + R} ${y}Z`).join(' ');
const board = y => `M3 ${y}H97A3 3 0 0 1 97 ${y + 6}H3A3 3 0 0 1 3 ${y}Z`;
const boards = board(42) + ' ' + board(92);
const SLOT = { x: X[1] + 1.75, y: 59.75, w: W - 3.5, h: H - 3.5, r: 4.5, sw: 3.5 };
const slotEl = (stroke) => `<rect x="${SLOT.x}" y="${SLOT.y}" width="${SLOT.w}" height="${SLOT.h}" rx="${SLOT.r}" fill="none" stroke="${stroke}" stroke-width="${SLOT.sw}"/>`;
const markG = (fill, slot = fill) => `<path d="${items} ${boards}" fill="${fill}"/>${slotEl(slot)}`;

// ---- kata ----
function textPath(font, str, size, x, y, track = 0) {
  let cx = x, d = '';
  const glyphs = font.stringToGlyphs(str);
  glyphs.forEach((g, i) => {
    d += g.getPath(cx, y, size).toPathData(2);
    let adv = g.advanceWidth * size / font.unitsPerEm;
    if (i < glyphs.length - 1) adv += font.getKerningValue(g, glyphs[i + 1]) * size / font.unitsPerEm;
    cx += adv + track * size;
  });
  return { d, w: cx - x - track * size };
}

const WS = 70, TR = 0.045;               // ukuran huruf LOGBOOK SBA dan tracking
const cap = 0.7 * WS;                    // tinggi huruf kapital Plus Jakarta Sans
const MH = 100, GAP = 30;                // tinggi tanda, jarak tanda ke kata
const base = MH / 2 + cap / 2;           // garis dasar: kata berpusat vertikal pada tanda
const lb = textPath(sans, 'LOGBOOK', WS, MH + GAP, base, TR);
const sp = 0.32 * WS;
const sb = textPath(sans, 'SBA', WS, MH + GAP + lb.w + sp, base, TR);
const LW = Math.ceil(MH + GAP + lb.w + sp + sb.w);

function lockup({ mark, word, accent, bg = null, pad = 0 }) {
  const w = LW + pad * 2, h = MH + pad * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${bg ? `<rect width="${w}" height="${h}" fill="${bg}"/>` : ''}<g transform="translate(${pad},${pad})">${markG(mark, mark)}<path d="${lb.d}" fill="${word}"/><path d="${sb.d}" fill="${accent}"/></g></svg>`;
}
const markSvg = (fill, slot) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">${markG(fill, slot)}</svg>`;

const OUT = 'out'; mkdirSync(OUT, { recursive: true });
const w = (n, s) => writeFileSync(`${OUT}/${n}`, s);

// tanda lepas
w('logbook-mark-biru.svg', markSvg(C.blue));
w('logbook-mark-putih.svg', markSvg('#FFFFFF'));
w('logbook-mark-navy.svg', markSvg(C.navy));
w('logbook-mark-putih-biru.svg', markSvg('#FFFFFF', C.blueLt));
// lockup horizontal
w('logbook-horizontal-terang-transparan.svg', lockup({ mark: C.blue, word: C.ink, accent: C.blue }));
w('logbook-horizontal-gelap-transparan.svg', lockup({ mark: '#FFFFFF', word: C.onDark, accent: C.blueLt }));
w('logbook-horizontal-terang.svg', lockup({ mark: C.blue, word: C.ink, accent: C.blue, bg: C.light, pad: 56 }));
w('logbook-horizontal-gelap.svg', lockup({ mark: '#FFFFFF', word: C.onDark, accent: C.blueLt, bg: C.navy, pad: 56 }));

// ikon aplikasi (master 1024): kotak bulat biru + tanda putih; varian navy menyorot slot kosong dengan biru muda
const icon = (bg, k, r, mark, slot) => {
  const N = 1024, s = N * k / 100, o = (N - N * k) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${N} ${N}" width="${N}" height="${N}"><rect width="${N}" height="${N}" rx="${r * N}" fill="${bg}"/><g transform="translate(${o},${o}) scale(${s})">${markG(mark, slot)}</g></svg>`;
};
w('ikon-biru.svg', icon(C.blue, .56, .22, '#FFFFFF', '#FFFFFF'));
w('ikon-biru-penuh.svg', icon(C.blue, .5, 0, '#FFFFFF', '#FFFFFF'));         // maskable dan apple-touch: persegi penuh, tanda di zona aman
w('ikon-navy.svg', icon(C.navy, .56, .22, '#FFFFFF', C.blueLt));

// papan merek: kisi konstruksi di kanan, lockup di kiri (mengikuti papan JJ)
function papan(dark) {
  const bg = dark ? C.navy : C.light, ink = dark ? C.onDark : C.ink, acc = dark ? C.blueLt : C.blue, mk = dark ? '#FFFFFF' : C.blue, mt = dark ? C.muteD : C.mute;
  const g = (sw, dash) => `fill="none" stroke="${acc}" stroke-opacity=".85" stroke-width="${sw}"${dash ? ` stroke-dasharray="${dash}"` : ''}`;
  const sc = 5.7;
  const grid = `<g transform="translate(980,150) scale(${sc})">
    <path d="${items} ${boards}" ${g(0.28)}/>
    <rect x="${SLOT.x}" y="${SLOT.y}" width="${SLOT.w}" height="${SLOT.h}" rx="${SLOT.r}" ${g(0.28, '0.35 0.7')}/>
    <path d="M-10 45H110M-10 95H110M-10 8H110M4 -8V108M96 -8V108M38 -8V108M62 -8V108" ${g(0.2, '0.35 0.7')}/>
    <rect x="0" y="0" width="100" height="100" ${g(0.2, '0.35 0.7')}/></g>`;
  const lk = 1.0, lx = 150, ly = 436;
  const txt = (s, size, x, y, fill) => `<path d="${textPath(mono, s, size, x, y, 0.06).d}" fill="${fill}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1840 1140" width="1840" height="1140"><rect width="1840" height="1140" fill="${bg}"/>${grid}
  <g transform="translate(${lx},${ly}) scale(${lk})">${markG(mk, mk)}<path d="${lb.d}" fill="${ink}"/><path d="${sb.d}" fill="${acc}"/></g>
  ${txt('© LOGBOOK SBA · INPUT MINGGUAN SBA', 20, 150, 1012, mt)}
  <rect x="980" y="1000" width="285" height="14" fill="${acc}"/><rect x="1265" y="1000" width="285" height="14" fill="${dark ? '#F3F4F6' : C.ink}"/></svg>`;
}
w('board-light.svg', papan(false));
w('board-dark.svg', papan(true));
console.log('ok', LW);
