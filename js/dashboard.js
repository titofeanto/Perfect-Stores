import { db, doc, getDoc, collection, query, where, getDocs, authReady } from './firebase-init.js';
import { pickAccount, storeIsAllowed, switchAccount } from './store-filter.js?v=3';
import { loadAllStores, loadAllVersions, versionIdForPeriod, resolveListVersion, skuListForStore } from './store-data.js?v=2';
import { getWeeksForMonth, findWeekContaining, fmtShort, MONTHS_ID } from './weeks.js';
import { summarizeEntry, buildOosDetail, normalizeField, fieldTotal, fieldIsEmpty } from './entry-utils.js?v=3';
import { wireOosModal, showOosModal } from './oos-modal.js?v=8';
import { downloadAsExcel } from './export-utils.js';
import { esc, fmtTotal } from './dt-stock.js?v=1';
import { formatReportDate, loadDistributorStock, stockKeyOf, distCodeOf, distNameOf } from './stock-upload.js?v=4';
import { loadCompetitors } from './harga-data.js';

const TODAY = new Date();
const el = (id) => document.getElementById(id);

let stores = [];
let skuListCache = {}; // `${versi}:${scopeSlug}` -> daftar SKU (semua versi, untuk pilihan filter)
let versionsMeta = null; // data/versions.json
let versionData = {};    // id versi -> isi versi (stores, skus, sets)
let currentWeeks = [];
let distStockByArea = {}; // kunci: area atau area__kodeDistributor (lihat stockKeyOf)
let distMetaByArea = {}; // area -> {reportDate}
let rowsByStoreId = {};
let entriesByStore = null; // hasil fetch minggu terpilih; null = belum dimuat
// Filter dashboard. Set berisi nilai yang DIPILIH; semua terpilih = tidak ada filter.
const NO_BU = 'Lainnya';
const NO_CATEGORY = 'Lainnya';
const CHANNEL_ORDER = ['lmt-spm', 'local-minis', 'haba-dt'];
const CHANNEL_LABELS = { 'lmt-spm': 'LMT SPM', 'local-minis': 'Local Minis', 'haba-dt': 'Haba DT' };
const channelLabel = slug => CHANNEL_LABELS[slug] || slug;
let allChannels = [];
let selectedChannels = new Set();
let allAreas = [];
let allBus = [];
let allCategories = [];
let selectedAreas = new Set();
let selectedBus = new Set();
let selectedCategories = new Set();
let allFlags = [];
let selectedFlags = new Set();
let oppShowAll = false;
let selectedStoreIds = new Set();
let storeQuery = '';
let priceMonth = { key: null, byStore: null }; // priceEntries bulan terpilih: storeId -> {items, updatedAt}
let competitorsPromise = null; // barcode -> {competitorId: {brand, productName, packSize}}, dari Survei Harga (dimuat sekali, saat dibutuhkan)
function getCompetitors() {
  if (!competitorsPromise) competitorsPromise = loadCompetitors();
  return competitorsPromise;
}

async function init() {
  await authReady;
  const { mapping } = await pickAccount();
  const loaded = await loadAllVersions();
  versionsMeta = loaded.meta;
  versionData = loaded.versions;
  const allStores = await loadAllStores();   // gabungan semua versi: minggu lama masih menampilkan toko yang sudah dikeluarkan
  stores = allStores.filter(s => storeIsAllowed(s.id));
  const nameLabel = document.getElementById('loggedInAs');
  if (nameLabel) nameLabel.textContent = mapping ? (mapping.name + (mapping.isMaster ? ' (semua toko)' : '')) : 'Semua toko';
  const logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) logoutBtn.addEventListener('click', switchAccount);
  if (!stores.length) {
    document.querySelector('.app').innerHTML = '<div class="card" style="margin-top:40px;"><p>Akun ini belum ter-mapping ke toko mana pun. Hubungi admin.</p></div>';
    return;
  }
  // Semua versi sudah dimuat: daftar SKU tiap toko dipilih per minggu (lihat store-data.js).
  for (const [vid, v] of Object.entries(versionData)) {
    for (const [slug, list] of Object.entries(v.skus)) skuListCache[`${vid}:${slug}`] = list;
  }
  await loadDistributorStockAll();
  initFilters();

  populateMonthSelect();
  populateWeekSelect();
  el('monthSel').addEventListener('change', () => { populateWeekSelect(); loadAndRender(); });
  el('weekSel').addEventListener('change', loadAndRender);
  wireOosModal();
  el('exportAllBtn').addEventListener('click', exportAllStores);
  initTableControls();
  el('exportPriceBtn').addEventListener('click', exportPriceData);

  await loadAndRender();
}

// distributorStock cuma menyimpan snapshot TERBARU (bukan histori per minggu) --
// dimuat sekali saja, bukan tergantung minggu yang dipilih.
async function loadDistributorStockAll() {
  // Satu entri per kombinasi area + distributor (satu area bisa dilayani dua distributor).
  const combos = new Map();
  for (const s of stores) combos.set(stockKeyOf(s), s);
  const results = await Promise.all([...combos].map(async ([key, s]) => {
    try {
      return [key, await loadDistributorStock(s.area, { code: distCodeOf(s), name: distNameOf(s) })];
    } catch (err) {
      console.error('Gagal memuat stock distributor', key, err);
      return [key, null];
    }
  }));
  distStockByArea = Object.fromEntries(results.map(([k, d]) => [k, (d && d.items) || {}]));
  distMetaByArea = Object.fromEntries(results.map(([k, d]) => [k, { reportDate: d && d.reportDate }]));
}

function populateMonthSelect() {
  const y = TODAY.getFullYear();
  const m = TODAY.getMonth();
  const options = [-1, 0, 1].map(delta => {
    let mm = m + delta, yy = y;
    if (mm < 0) { mm += 12; yy -= 1; }
    if (mm > 11) { mm -= 12; yy += 1; }
    return { y: yy, m: mm };
  });
  el('monthSel').innerHTML = options
    .map(o => `<option value="${o.y}-${o.m}">${MONTHS_ID[o.m].slice(0, 3)} ${o.y}</option>`)
    .join('');
  el('monthSel').value = `${y}-${m}`;
}

// Label ringkas supaya utuh di select HP: "Mgg 2 · 7–13 Des" atau "Mgg 5 · 28 Nov–4 Des".
function weekOptionLabel(w) {
  const sameMonth = w.start.getMonth() === w.end.getMonth();
  return `${w.label.replace('Minggu', 'Mgg')} · ${sameMonth ? w.start.getDate() : fmtShort(w.start)}–${fmtShort(w.end)}`;
}

function populateWeekSelect() {
  const [y, m] = el('monthSel').value.split('-').map(Number);
  currentWeeks = getWeeksForMonth(y, m);
  el('weekSel').innerHTML = currentWeeks
    .map((w, i) => `<option value="${i}">${weekOptionLabel(w)}</option>`)
    .join('');
  let idx = findWeekContaining(currentWeeks, TODAY);
  if (idx === -1) idx = 0;
  el('weekSel').value = idx;
}

// Skeleton kartu ringkasan dari dashboard.html, dipakai ulang tiap ganti minggu (dashboard.html #loadingNote).
const LOADING_SKELETON = el('loadingNote').innerHTML;

async function loadAndRender() {
  el('loadingNote').style.display = 'block';
  el('loadingNote').innerHTML = LOADING_SKELETON;
  el('dashboardContent').style.display = 'none';

  const week = currentWeeks[+el('weekSel').value];
  const periodKey = week.periodKey;

  const fetched = {};
  try {
    const q = query(collection(db, 'entries'), where('periodKey', '==', periodKey));
    const snap = await getDocs(q);
    snap.forEach(d => { fetched[d.data().storeId] = d.data(); });
  } catch (err) {
    console.error('Gagal memuat rekap:', err);
    el('loadingNote').textContent = 'Gagal memuat data. Cek koneksi internet lalu refresh halaman.';
    return;
  }
  entriesByStore = fetched;
  try {
    await loadPriceMonth(monthlyPeriodKey(), true);
  } catch (err) {
    console.error('Gagal memuat data Survei Harga:', err);
    priceMonth = { key: null, byStore: null };
  }

  renderDashboard();

  el('loadingNote').style.display = 'none';
  el('dashboardContent').style.display = 'block';
}

// Susun ulang rekap dari data minggu yang sudah di-fetch, sesuai filter Area / Flag SKU / Bisnis Unit / Toko.
// Filter Flag SKU dan Bisnis Unit menyaring SKU wajib (bukan toko), jadi Lengkap / OSA / Tidak ada ikut
// dihitung ulang hanya dari SKU yang lolos (mis. hanya flag COTC). Toko tanpa SKU di BU terpilih tidak ditampilkan.
function renderDashboard() {
  if (!entriesByStore) return;
  const week = currentWeeks[+el('weekSel').value];
  const rows = [];
  // Toko minggu ini: toko di daftar yang berlaku untuk minggu itu + toko yang sudah punya entry (mis. toko lama).
  const weekStoreIds = new Set(versionData[versionIdForPeriod(versionsMeta, week.periodKey)].stores.map(s => s.id));
  for (const store of activeStores()) {
    const entry = entriesByStore[store.id] || null;
    if (!weekStoreIds.has(store.id) && !entry) continue;
    const listVersion = resolveListVersion(versionsMeta, entry, week.periodKey);
    const skuList = skuListFor(store, listVersion).filter(skuPassesFilter);
    if (!skuList.length) continue;
    const summary = summarizeEntry(entry ? entry.items : null, skuList);
    const oosDetail = buildOosDetail(entry ? entry.items : null, skuList, distStockByArea[stockKeyOf(store)] || {});
    let status = 'notstarted';
    if (entry && entry.submitted) status = 'submitted';
    else if (entry) status = 'progress';
    rows.push({ store, entry, summary, status, oosDetail, listVersion });
  }
  rowsByStoreId = Object.fromEntries(rows.map(r => [r.store.id, r]));

  renderListVersionInfo(rows);
  renderMetrics(rows);
  renderAreaSummary(rows);
  renderChannelSummary(rows);
  renderFlagAvailability(rows);
  renderOpportunities(rows);
  renderPriceProgress(rows);
  renderTable(rows, week);
  renderFilterInfo(rows.length);
}

function skuPassesFilter(sku) {
  return selectedBus.has(sku.bu || NO_BU) && selectedFlags.has(sku.flag || 'COTC') && selectedCategories.has(sku.category || NO_CATEGORY);
}

// Produk di luar SKU wajib (SKU Promo / tambahan manual) tidak punya flag/BU/category:
// hanya ikut dihitung bila filter SKU sedang tidak dipersempit.
function skuFilterNarrowed() {
  return selectedBus.size < allBus.length || selectedFlags.size < allFlags.length || selectedCategories.size < allCategories.length;
}

const priceFilled = v => v !== undefined && v !== null && v !== '';

async function loadPriceMonth(periodKey, refresh) {
  if (!refresh && priceMonth.key === periodKey && priceMonth.byStore) return priceMonth.byStore;
  const q = query(collection(db, 'priceEntries'), where('periodKey', '==', periodKey));
  const snap = await getDocs(q);
  const byStore = {};
  snap.forEach(d => {
    const data = d.data();
    if (data.storeId) byStore[data.storeId] = { items: data.items || {}, updatedAt: data.updatedAt || null };
  });
  priceMonth = { key: periodKey, byStore };
  return byStore;
}

// Jumlah harga yang sudah diisi 1 toko, hanya untuk produk yang lolos filter SKU.
function countStorePrices(items, skuByBarcode) {
  const narrowed = skuFilterNarrowed();
  let unilever = 0, competitor = 0;
  for (const [key, it] of Object.entries(items || {})) {
    const sku = skuByBarcode[key];
    if (sku ? !skuPassesFilter(sku) : narrowed) continue;
    if (priceFilled(it.unileverPrice)) unilever++;
    competitor += Object.values(it.competitorPrices || {}).filter(priceFilled).length;
  }
  return { unilever, competitor };
}

function fmtDate(ts) {
  const d = ts && ts.toDate ? ts.toDate() : null;
  return d ? d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' }) : '';
}

function renderPriceProgress(rows) {
  const box = el('priceProgress');
  if (!priceMonth.byStore) {
    el('priceInfo').textContent = 'Gagal memuat data Survei Harga';
    el('pricePct').textContent = '-';
    el('priceDetail').textContent = '';
    el('priceBar').style.width = '0%';
    box.innerHTML = '';
    return;
  }
  const stats = rows.map(r => {
    const pe = priceMonth.byStore[r.store.id];
    const skuByBarcode = Object.fromEntries(skuListFor(r.store, r.listVersion).map(s => [s.barcode, s]));
    const c = countStorePrices(pe && pe.items, skuByBarcode);
    return { store: r.store, ...c, done: c.unilever > 0, updatedAt: pe && pe.updatedAt };
  });
  const total = stats.length;
  const done = stats.filter(s => s.done);
  const pct = total ? Math.round((done.length / total) * 100) : 0;
  const sumU = stats.reduce((s, x) => s + x.unilever, 0);
  const sumK = stats.reduce((s, x) => s + x.competitor, 0);

  el('priceInfo').textContent = total
    ? `${done.length}/${total} toko sudah input · ${pct}% · ${total - done.length} belum`
    : 'Tidak ada toko untuk filter ini.';
  el('pricePct').textContent = pct + '%';
  el('priceDetail').textContent = `${done.length}/${total} toko · ${sumU} harga Unilever · ${sumK} harga kompetitor`;
  el('priceBar').style.width = pct + '%';

  const areas = [...new Set(stats.map(s => s.store.area))].sort();
  const areaHtml = areas.map(area => {
    const a = stats.filter(s => s.store.area === area);
    const d = a.filter(s => s.done).length;
    const p = Math.round((d / a.length) * 100);
    return `<div class="sum-row"><span>${esc(area)} (${a.length} toko)</span><span>${d}/${a.length} sudah input · ${p}%</span></div>`;
  }).join('');

  const notDone = stats.filter(s => !s.done)
    .sort((a, b) => a.store.area.localeCompare(b.store.area) || a.store.name.localeCompare(b.store.name));
  const notDoneHtml = notDone.map(s => `<div class="sum-row"><span>${esc(s.store.name)}</span><span class="price-none">${esc(s.store.area)}${s.competitor ? ` · ${s.competitor} harga kompetitor saja` : ''}</span></div>`).join('');

  const doneSorted = [...done].sort((a, b) => b.unilever - a.unilever || a.store.name.localeCompare(b.store.name));
  const doneHtml = doneSorted.map(s => {
    const when = fmtDate(s.updatedAt);
    return `<div class="sum-row"><span>${esc(s.store.name)}<br><small style="color:var(--text-secondary);">${esc(s.store.area)}${when ? ` · update ${esc(when)}` : ''}</small></span><span class="price-done">${s.unilever} Unilever · ${s.competitor} kompetitor</span></div>`;
  }).join('');

  const caret = '<span class="opp-caret">&#9656;</span>';
  box.innerHTML = total ? `
    <details class="sub-list"><summary><span>Per area</span>${caret}</summary>${areaHtml}</details>
    <details class="sub-list"><summary><span>Belum input harga (${notDone.length} toko)</span>${caret}</summary>${notDoneHtml || '<p class="upload-status">Semua toko sudah input.</p>'}</details>
    <details class="sub-list"><summary><span>Sudah input harga (${done.length} toko)</span>${caret}</summary>${doneHtml || '<p class="upload-status">Belum ada toko yang input harga bulan ini.</p>'}</details>`
    : '';
}

// Versi daftar toko/SKU yang dipakai rekap minggu ini (toko yang datanya sudah terisi bisa masih memakai versi lama).
function renderListVersionInfo(rows) {
  const counts = {};
  for (const r of rows) counts[r.listVersion] = (counts[r.listVersion] || 0) + 1;
  const byId = Object.fromEntries(versionsMeta.versions.map(v => [v.id, v]));
  const parts = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([id, n]) => {
    const v = byId[id];
    const since = v.effectiveFrom <= '2000-01-01' ? 'daftar awal' : `berlaku ${formatReportDate(v.effectiveFrom)}`;
    const upd = v.updatedAt ? `, diperbarui ${formatReportDate(v.updatedAt)}` : '';
    return `${n} toko: ${esc(v.label)} (${since}${upd})`;
  });
  el('listVersionSummary').textContent = `Versi daftar SKU & toko · ${parts.length} versi dipakai`;
  el('listVersionInfo').innerHTML = `Daftar SKU &amp; toko yang dipakai: ${parts.join(' &middot; ') || '-'}. <a href="versi.html" style="color:var(--accent);">Lihat riwayat versi</a>`;
}

// Daftar SKU wajib 1 toko pada 1 versi; kosong bila toko tidak ada di versi itu.
function skuListFor(store, versionId) {
  const v = versionData[versionId];
  return v && v.storeSet[store.id] ? skuListForStore(v, store) : [];
}

// ---------- Filter (Area / Bisnis Unit / Toko) ----------

function initFilters() {
  allChannels = [...new Set(stores.map(s => s.scopeSlug))].sort((a, b) => {
    const ia = CHANNEL_ORDER.indexOf(a), ib = CHANNEL_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });
  allAreas = [...new Set(stores.map(s => s.area))].sort();
  const buSet = new Set();
  for (const list of Object.values(skuListCache)) for (const sku of list) buSet.add(sku.bu || NO_BU);
  allBus = [...buSet].sort();
  const categorySet = new Set();
  for (const list of Object.values(skuListCache)) for (const sku of list) categorySet.add(sku.category || NO_CATEGORY);
  allCategories = [...categorySet].sort();
  const flagSet = new Set();
  for (const list of Object.values(skuListCache)) for (const sku of list) flagSet.add(sku.flag || 'COTC');
  allFlags = [...flagSet].sort((a, b) => {
    const ia = FLAG_ORDER.indexOf(a), ib = FLAG_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });
  resetFilters(false);

  el('storeQuery').addEventListener('input', (e) => { storeQuery = e.target.value; renderStoreChecklist(); renderDashboard(); });
  el('storePickAll').addEventListener('click', () => { visibleStores().forEach(s => selectedStoreIds.add(s.id)); renderStoreChecklist(); renderDashboard(); });
  el('storePickNone').addEventListener('click', () => { visibleStores().forEach(s => selectedStoreIds.delete(s.id)); renderStoreChecklist(); renderDashboard(); });
  el('filterReset').addEventListener('click', () => resetFilters(true));
  el('oppMore').addEventListener('click', () => { oppShowAll = !oppShowAll; renderDashboard(); });
}

function resetFilters(rerender) {
  selectedChannels = new Set(allChannels);
  selectedAreas = new Set(allAreas);
  selectedBus = new Set(allBus);
  selectedCategories = new Set(allCategories);
  selectedFlags = new Set(allFlags);
  oppShowAll = false;
  selectedStoreIds = new Set(stores.map(s => s.id));
  storeQuery = '';
  el('storeQuery').value = '';
  renderFilterDropdowns();
  renderStoreChecklist();
  if (rerender) renderDashboard();
}

// Filter multi-pilih dalam bentuk dropdown berisi centang. Set berisi nilai yang dicentang;
// semua dicentang = tidak ada filter. storeLevel: filter toko (daftar "Pilih toko manual" ikut berubah).
const FILTER_DEFS = [
  { key: 'channel', title: 'Channel', all: () => allChannels, sel: () => selectedChannels, storeLevel: true,
    label: slug => channelLabel(slug), count: slug => stores.filter(s => s.scopeSlug === slug).length },
  { key: 'area', title: 'Area', all: () => allAreas, sel: () => selectedAreas, storeLevel: true,
    label: a => a, count: a => stores.filter(s => s.area === a).length },
  { key: 'flag', title: 'Flag SKU', all: () => allFlags, sel: () => selectedFlags, label: f => FLAG_LABELS[f] || f },
  { key: 'bu', title: 'Bisnis unit', all: () => allBus, sel: () => selectedBus, label: v => v },
  { key: 'category', title: 'Category', all: () => allCategories, sel: () => selectedCategories, label: v => v }
];

function ddValueText(f) {
  const all = f.all(), set = f.sel();
  if (set.size === all.length) return 'Semua';
  if (!set.size) return 'Belum dipilih';
  if (set.size === 1) return f.label([...set][0]);
  return `${set.size} dari ${all.length} dipilih`;
}

function renderFilterDropdowns() {
  const box = el('filterDropdowns');
  box.innerHTML = FILTER_DEFS.map(f => `
    <details class="dd" data-key="${f.key}">
      <summary><span class="dd-k">${esc(f.title)}</span><span class="dd-v"></span></summary>
      <div class="dd-panel" role="group" aria-label="${esc(f.title)}">
        <label class="dd-opt dd-all"><input type="checkbox" value="__all__"><span>Semua</span></label>
        ${f.all().map(v => `<label class="dd-opt"><input type="checkbox" value="${esc(v)}"><span>${esc(f.label(v))}</span>${f.count ? `<small>${f.count(v)}</small>` : ''}</label>`).join('')}
      </div>
    </details>`).join('');
  FILTER_DEFS.forEach(f => {
    const dd = box.querySelector(`.dd[data-key="${f.key}"]`);
    syncDropdown(f, dd);
    dd.addEventListener('toggle', () => {
      if (dd.open) box.querySelectorAll('.dd[open]').forEach(o => { if (o !== dd) o.open = false; });
    });
    dd.querySelector('.dd-panel').addEventListener('change', (e) => {
      const v = e.target.value, set = f.sel();
      if (v === '__all__') { set.clear(); if (e.target.checked) f.all().forEach(x => set.add(x)); }
      else if (e.target.checked) set.add(v); else set.delete(v);
      syncDropdown(f, dd);
      if (f.key === 'flag') oppShowAll = false;
      if (f.storeLevel) renderStoreChecklist();
      renderDashboard();
    });
  });
}

function syncDropdown(f, dd) {
  const all = f.all(), set = f.sel();
  dd.querySelector('.dd-v').textContent = ddValueText(f);
  dd.classList.toggle('narrowed', set.size < all.length);
  dd.querySelectorAll('input').forEach(cb => {
    if (cb.value === '__all__') {
      cb.checked = set.size === all.length;
      cb.indeterminate = set.size > 0 && set.size < all.length;
    } else cb.checked = set.has(cb.value);
  });
}

// Dropdown tertutup saat tap di luar atau tekan Escape.
document.addEventListener('click', (e) => {
  document.querySelectorAll('#filterDropdowns .dd[open]').forEach(dd => { if (!dd.contains(e.target)) dd.open = false; });
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  document.querySelectorAll('#filterDropdowns .dd[open]').forEach(dd => { dd.open = false; dd.querySelector('summary').focus(); });
});

// Toko yang lolos filter Area + kotak cari (dasar untuk daftar centang di bawah).
function visibleStores() {
  const q = storeQuery.trim().toLowerCase();
  return stores.filter(s => selectedChannels.has(s.scopeSlug) && selectedAreas.has(s.area) && (!q || s.name.toLowerCase().includes(q)));
}

// Toko yang benar-benar ditampilkan di dashboard: lolos filter Area + cari + dicentang.
function activeStores() {
  return visibleStores().filter(s => selectedStoreIds.has(s.id));
}

function renderStoreChecklist() {
  const list = visibleStores().sort((a, b) => a.area.localeCompare(b.area) || a.name.localeCompare(b.name));
  el('storeChecklist').innerHTML = list.length
    ? list.map(s => `
      <label class="store-check">
        <input type="checkbox" data-store-id="${esc(s.id)}" ${selectedStoreIds.has(s.id) ? 'checked' : ''}>
        <span>${esc(s.name)}</span>
        <span class="store-check-area">${esc(s.area)} &middot; ${esc(channelLabel(s.scopeSlug))}</span>
      </label>`).join('')
    : '<p class="upload-status" style="margin:8px 0;">Tidak ada toko yang cocok.</p>';
  el('storeChecklist').querySelectorAll('input[type=checkbox]').forEach(cb => {
    cb.addEventListener('change', () => {
      if (cb.checked) selectedStoreIds.add(cb.dataset.storeId); else selectedStoreIds.delete(cb.dataset.storeId);
      renderDashboard();
    });
  });
}

function renderFilterInfo(shownCount) {
  const visible = visibleStores();
  const checked = visible.filter(s => selectedStoreIds.has(s.id)).length;
  el('storePickerSummary').textContent = `Pilih toko manual (${checked} dari ${visible.length} dicentang)`;
  el('filterInfo').textContent = `${shownCount} dari ${stores.length} toko`;
}

function renderMetrics(rows) {
  const total = rows.length;
  const submitted = rows.filter(r => r.status === 'submitted').length;
  const notSubmitted = total - submitted;
  const avgPct = total ? Math.round(rows.reduce((sum, r) => sum + r.summary.pct, 0) / total) : 0;
  const totalSku = rows.reduce((s, r) => s + r.summary.total, 0);
  const totalAda = rows.reduce((s, r) => s + r.summary.ada, 0);
  const osaPct = totalSku ? Math.round((totalAda / totalSku) * 100) : 0;
  el('mTotal').textContent = total;
  el('mSubmitted').textContent = submitted;
  el('mNotSubmitted').textContent = notSubmitted;
  el('mAvgPct').textContent = avgPct + '%';
  el('mOsa').textContent = `${osaPct}%`;
  const osaBar = el('mOsaBar'); // belum ada di HTML versi lama yang masih tersimpan di cache
  if (osaBar) osaBar.style.width = osaPct + '%';
  el('mOsaDetail').textContent = `${totalAda}/${totalSku} SKU-toko tersedia`;
  el('osaInfo').textContent = `${osaPct}% · ${totalAda}/${totalSku} SKU-toko tersedia`;
}

function renderAreaSummary(rows) {
  const areas = [...new Set(rows.map(r => r.store.area))].sort();
  el('areaInfo').textContent = `${areas.length} area · ${submittedCount(rows)}/${rows.length} toko kirim`;
  el('areaSummary').innerHTML = areas.map(area => {
    const areaRows = rows.filter(r => r.store.area === area);
    const submitted = areaRows.filter(r => r.status === 'submitted').length;
    const avgPct = Math.round(areaRows.reduce((s, r) => s + r.summary.pct, 0) / areaRows.length);
    return `<div class="sum-row">
      <span>${area} (${areaRows.length} toko)</span>
      <span>${submitted}/${areaRows.length} kirim &middot; rata-rata ${avgPct}%</span>
    </div>`;
  }).join('');
}

function renderChannelSummary(rows) {
  const slugs = allChannels.filter(slug => rows.some(r => r.store.scopeSlug === slug));
  el('channelInfo').textContent = `${slugs.length} channel · ${submittedCount(rows)}/${rows.length} toko kirim`;
  el('channelSummary').innerHTML = slugs.length ? slugs.map(slug => {
    const chRows = rows.filter(r => r.store.scopeSlug === slug);
    const submitted = chRows.filter(r => r.status === 'submitted').length;
    const avgPct = Math.round(chRows.reduce((s, r) => s + r.summary.pct, 0) / chRows.length);
    return `<div class="sum-row">
      <span>${esc(channelLabel(slug))} (${chRows.length} toko)</span>
      <span>${submitted}/${chRows.length} kirim &middot; rata-rata ${avgPct}%</span>
    </div>`;
  }).join('') : '<p class="upload-status" style="margin:4px 0;">Tidak ada data.</p>';
}

function submittedCount(rows) {
  return rows.filter(r => r.status === 'submitted').length;
}

function statusPillHtml(status) {
  if (status === 'submitted') return '<span class="status-pill submitted">Sudah kirim</span>';
  if (status === 'progress') return '<span class="status-pill progress">Sedang diisi</span>';
  return '<span class="status-pill notstarted">Belum mulai</span>';
}

const FLAG_LABELS = { 'COTC': 'COTC', 'MARKET MAKING': 'Market making', 'NPD': 'NPD', 'BANDED': 'Banded' };
const FLAG_ORDER = ['COTC', 'MARKET MAKING', 'NPD', 'BANDED'];

// Persentase SKU yang stock-nya > 0 (tersedia di toko), diagregasi lintas semua toko, per flag.
// "Belum diisi" tidak dihitung sebagai tersedia maupun tidak tersedia -- cuma dikeluarkan
// dari pembilang, supaya persentase tidak salah tafsir sebelum data lengkap semua.
function renderFlagAvailability(rows) {
  const agg = {};
  for (const r of rows) {
    for (const [flag, stats] of Object.entries(r.summary.byFlag || {})) {
      if (!agg[flag]) agg[flag] = { total: 0, ada: 0, belumIsi: 0 };
      agg[flag].total += stats.total;
      agg[flag].ada += stats.ada;
      agg[flag].belumIsi += stats.belumIsi;
    }
  }
  const flags = FLAG_ORDER.filter(f => agg[f]);
  el('flagAvailability').innerHTML = flags.map(flag => {
    const stats = agg[flag];
    const pct = stats.total ? Math.round((stats.ada / stats.total) * 100) : 0;
    return `
      <div class="flag-row">
        <div class="flag-head">
          <span>${FLAG_LABELS[flag] || flag}</span>
          <span>${stats.ada}/${stats.total} tersedia &middot; ${pct}%</span>
        </div>
        <div class="shelf soft" aria-hidden="true"><i style="width:${pct}%;"></i></div>
      </div>
    `;
  }).join('') || '<p class="upload-status">Belum ada data untuk periode ini.</p>';
}

const FLAG_BADGE_CLASS = { 'COTC': 'flag-cotc', 'MARKET MAKING': 'flag-market', 'NPD': 'flag-npd', 'BANDED': 'flag-banded' };
const OPP_LIMIT = 5;

// Peluang order: SKU yang kosong di toko (stock 0) dirangkum lintas toko yang lolos filter, lengkap dengan
// stock DT per area -- supaya jelas SKU mana (mis. flag COTC) yang bisa dikejar ordernya sekarang.
// Urutan: paling banyak toko yang bisa dikejar (ada stock DT di area tokonya) di atas.
function renderOpportunities(rows) {
  const bySku = new Map();
  for (const r of rows) {
    for (const d of r.oosDetail) {
      let o = bySku.get(d.barcode);
      if (!o) { o = { barcode: d.barcode, name: d.name, flag: d.flag || 'COTC', isi: d.isi, stores: [] }; bySku.set(d.barcode, o); }
      o.stores.push({ name: r.store.name, area: r.store.area, dtQty: d.dtQty, hasDtData: d.hasDtData });
    }
  }
  const all = [...bySku.values()].map(o => ({ ...o, chase: o.stores.filter(s => s.hasDtData && s.dtQty > 0).length }));
  const chasable = all.filter(o => o.chase > 0)
    .sort((a, b) => b.chase - a.chase || b.stores.length - a.stores.length || a.name.localeCompare(b.name));
  const noDt = all.length - chasable.length;
  const picked = !selectedFlags.size ? 'tidak ada flag dipilih'
    : selectedFlags.size < allFlags.length ? [...selectedFlags].map(f => FLAG_LABELS[f] || f).join(' + ') : 'semua flag';
  el('oppTitle').textContent = `Peluang order, ${picked}`;
  const storeSku = all.reduce((s, o) => s + o.stores.length, 0);
  el('oppSummary').textContent = all.length
    ? `${chasable.length} bisa dikejar · ${all.length} SKU kosong di toko` + (noDt ? ` · ${noDt} kosong di DT` : '')
    : 'Tidak ada SKU kosong di toko';
  el('oppNote').textContent = all.length
    ? `${chasable.length} SKU bisa dikejar (ada stock di DT) dari ${all.length} SKU yang kosong di toko (${storeSku} kombinasi toko-SKU).`
      + (noDt ? ` ${noDt} SKU kosong juga di DT: Request SPO / tanya kapan datang.` : '')
    : 'Tidak ada SKU kosong di toko untuk filter ini.';

  const shown = oppShowAll ? chasable : chasable.slice(0, OPP_LIMIT);
  el('oppList').innerHTML = shown.map(o => {
    const byArea = {};
    for (const s of o.stores) {
      const a = byArea[s.area] || (byArea[s.area] = { dtQty: s.dtQty, hasDtData: s.hasDtData, names: [] });
      a.names.push(s.name);
    }
    const areas = Object.entries(byArea).sort((x, y) => y[1].dtQty - x[1].dtQty);
    const dtParts = areas.filter(([, a]) => a.dtQty > 0).map(([area, a]) => `${esc(area)} ${a.dtQty} pcs`);
    const areaHtml = areas.map(([area, a]) => {
      const status = !a.hasDtData ? '<span class="empty">data DT belum di-upload</span>'
        : a.dtQty > 0 ? `<span class="stock">stock DT ${fmtTotal(a.dtQty, o.isi)} (= ${a.dtQty} pcs)</span>`
        : '<span class="empty">DT kosong - Request SPO</span>';
      return `<div class="opp-area"><b>${esc(area)}: ${status}</b><span class="stores">${a.names.map(esc).join(', ')}</span></div>`;
    }).join('');
    return `
      <details class="opp-item">
        <summary>
          <span class="opp-top">
            <span class="badge ${FLAG_BADGE_CLASS[o.flag] || 'flag-cotc'}">${esc(FLAG_LABELS[o.flag] || o.flag)}</span>
            <span class="opp-name">${esc(o.name)}</span>
            <span class="opp-caret">&#9656;</span>
          </span>
          <span class="opp-meta">Kosong di <b>${o.stores.length} toko</b> &middot; bisa dikejar di ${o.chase} toko &middot; DT: ${dtParts.join(', ') || '-'}</span>
        </summary>
        <div class="opp-detail">
          <span class="opp-code">Barcode ${esc(o.barcode)}</span>
          ${areaHtml}
        </div>
      </details>`;
  }).join('');
  const more = el('oppMore');
  if (chasable.length > OPP_LIMIT) {
    more.style.display = 'block';
    more.textContent = oppShowAll ? `Tampilkan ${OPP_LIMIT} teratas saja` : `Tampilkan semua ${chasable.length} SKU`;
  } else {
    more.style.display = 'none';
  }
}

const TABLE_LIMIT = 20;
let tableShowAll = false;
const STATUS_PRIORITY = { submitted: 0, progress: 1, notstarted: 2 };
const byName = (a, b) => a.store.name.localeCompare(b.store.name);
const ROW_SORTS = {
  status: (a, b) => STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status] || b.summary.pct - a.summary.pct || byName(a, b),
  oos: (a, b) => b.summary.tidakAda - a.summary.tidakAda || byName(a, b),
  'osa-asc': (a, b) => a.summary.osaPct - b.summary.osaPct || byName(a, b),
  'osa-desc': (a, b) => b.summary.osaPct - a.summary.osaPct || byName(a, b),
  'lengkap-asc': (a, b) => a.summary.pct - b.summary.pct || byName(a, b),
  name: byName,
  area: (a, b) => a.store.area.localeCompare(b.store.area) || byName(a, b)
};

function sortRows(rows, key) {
  return [...rows].sort(ROW_SORTS[key] || ROW_SORTS.status);
}

function initTableControls() {
  const sel = el('tableSort');
  try {
    const saved = localStorage.getItem('dashTableSort');
    if (saved && ROW_SORTS[saved]) sel.value = saved;
  } catch (e) { /* storage tidak tersedia */ }
  sel.addEventListener('change', () => {
    try { localStorage.setItem('dashTableSort', sel.value); } catch (e) { /* abaikan */ }
    renderDashboard();
  });
  el('tableMore').addEventListener('click', () => { tableShowAll = !tableShowAll; renderDashboard(); });
}

function renderTable(rows, week) {
  const sorted = sortRows(rows, el('tableSort').value);

  const progress = rows.filter(r => r.status === 'progress').length;
  el('tableInfo').textContent = `${rows.length} toko · ${submittedCount(rows)} sudah kirim · ${progress} sedang diisi · ${rows.length - submittedCount(rows) - progress} belum mulai`;
  const more = el('tableMore');
  if (!sorted.length) {
    el('recapTableBody').innerHTML = '<tr><td colspan="7" style="white-space:normal;">Tidak ada toko yang cocok dengan filter</td></tr>';
    more.style.display = 'none';
    return;
  }
  if (sorted.length > TABLE_LIMIT) {
    more.style.display = 'block';
    more.textContent = tableShowAll ? `Tampilkan ${TABLE_LIMIT} teratas saja` : `Tampilkan semua ${sorted.length} toko`;
  } else {
    more.style.display = 'none';
  }
  const shown = tableShowAll ? sorted : sorted.slice(0, TABLE_LIMIT);

  el('recapTableBody').innerHTML = shown.map(r => {
    const link = `index.html?store=${encodeURIComponent(r.store.id)}&period=${encodeURIComponent(week.periodKey)}`;
    const tidakAdaCell = r.summary.tidakAda > 0
      ? `<button type="button" class="oos-link" data-store-id="${r.store.id}" aria-label="Lihat ${r.summary.tidakAda} SKU tidak ada di ${esc(r.store.name)}"><span class="oos-n">${r.summary.tidakAda}</span><span class="oos-cta">Lihat SKU</span></button>`
      : '<span class="oos-zero">0 kosong</span>';
    return `
      <tr>
        <td class="name-cell">${r.store.name}</td>
        <td class="area-cell">${r.store.area}</td>
        <td class="meta-cell">${esc(r.store.area)} &middot; Lengkap ${r.summary.lengkap}/${r.summary.total} &middot; OSA ${r.summary.osaPct}%</td>
        <td class="status-cell">${statusPillHtml(r.status)}</td>
        <td class="lengkap-cell" data-label="Lengkap">
          <div class="pct-bar-wrap">
            <div class="pct-bar-track"><div class="pct-bar-fill" style="width:${r.summary.pct}%;"></div></div>
            <span>${r.summary.lengkap}/${r.summary.total}</span>
          </div>
        </td>
        <td class="osa-cell" data-label="OSA">
          <div class="pct-bar-wrap">
            <div class="pct-bar-track"><div class="pct-bar-fill" style="width:${r.summary.osaPct}%;"></div></div>
            <span>${r.summary.osaPct}%</span>
          </div>
        </td>
        <td class="oos-cell" data-label="Tidak ada">${tidakAdaCell}</td>
        <td class="act-cell"><div class="row-actions">
          <a class="open-link" href="${link}">Buka</a>
          <button type="button" class="export-store-link" data-store-id="${r.store.id}">Export</button>
        </div></td>
      </tr>
    `;
  }).join('');

  el('recapTableBody').querySelectorAll('.oos-link').forEach(btn => {
    btn.addEventListener('click', () => openOosModal(btn.dataset.storeId, week));
  });
  el('recapTableBody').querySelectorAll('.export-store-link').forEach(btn => {
    btn.addEventListener('click', () => exportOneStore(btn.dataset.storeId, btn));
  });
}

function fieldValue(raw, isi) {
  const f = normalizeField(raw);
  return fieldIsEmpty(f) ? '' : fieldTotal(f, isi);
}

// Kolom stock distributor pada saat SBA mengirim rekap (dari entry.dtSnapshot, diisi app.js saat kirim).
// Rekap lama yang dikirim sebelum fitur ini tidak punya snapshot, jadi kolomnya diberi keterangan.
function dtExportColumns(data, sku) {
  const snap = data.dtSnapshot;
  const sentAt = data.submittedAt && data.submittedAt.toDate ? data.submittedAt.toDate() : null;
  const cols = {
    WaktuKirim: data.submitted && sentAt ? sentAt.toLocaleString('id-ID') : '',
    StockDT_saat_kirim_pcs: '',
    StockDT_saat_kirim: '',
    TanggalLaporanDT: ''
  };
  if (snap && snap.hasData) {
    const pcs = Number(snap.pcs && snap.pcs[sku.barcode]) || 0;
    cols.StockDT_saat_kirim_pcs = pcs;
    cols.StockDT_saat_kirim = fmtTotal(pcs, sku.isi);
    cols.TanggalLaporanDT = snap.reportDate ? formatReportDate(snap.reportDate) : '';
  } else if (data.submitted) {
    cols.StockDT_saat_kirim = snap ? 'Laporan DT belum di-upload' : 'Tidak tercatat (dikirim sebelum fitur ini)';
  }
  return cols;
}

// Export 1 toko: SEMUA periode/minggu yang pernah diisi (bukan cuma bulan yang sedang dipilih).
async function exportOneStore(storeId, triggerEl) {
  const store = stores.find(s => s.id === storeId);
  if (!store) return;
  const original = triggerEl ? triggerEl.textContent : null;
  if (triggerEl) { triggerEl.textContent = '...'; triggerEl.style.pointerEvents = 'none'; }
  try {
    const q = query(collection(db, 'entries'), where('storeId', '==', storeId));
    const snap = await getDocs(q);
    const rows = [];
    snap.forEach(d => {
      const data = d.data();
      const items = data.items || {};
      const listVersion = resolveListVersion(versionsMeta, data, data.periodKey);
      for (const sku of skuListFor(store, listVersion)) {
        const it = items[sku.barcode] || {};
        rows.push({
          Toko: store.name,
          Area: store.area,
          ScopeChannel: store.scopeChannel,
          Periode: data.periodKey || '',
          MingguMulai: data.weekStart ? data.weekStart.slice(0, 10) : '',
          MingguSelesai: data.weekEnd ? data.weekEnd.slice(0, 10) : '',
          Flag: sku.flag || '',
          Barcode: sku.barcode,
          PCCode: sku.pcode || '',
          NamaProduk: sku.name,
          Stock_pcs: fieldValue(it.stock, sku.isi),
          Order_pcs: fieldValue(it.order, sku.isi),
          Masuk_pcs: fieldValue(it.masuk, sku.isi),
          Jual_pcs: fieldValue(it.jual, sku.isi),
          SudahKirim: data.submitted ? 'Ya' : 'Tidak',
          VersiDaftarSKU: listVersion,
          ...dtExportColumns(data, sku)
        });
      }
    });
    if (!rows.length) {
      alert(`Belum ada data yang bisa di-export untuk ${store.name}.`);
      return;
    }
    downloadAsExcel(rows, `rekap_${store.name.replace(/[^a-z0-9]+/gi, '_')}.xlsx`, 'Rekap');
  } catch (err) {
    console.error('Gagal export toko:', err);
    alert('Gagal export: ' + (err.message || err));
  } finally {
    if (triggerEl) { triggerEl.textContent = original; triggerEl.style.pointerEvents = ''; }
  }
}

// Export semua toko: cuma untuk bulan yang sedang dipilih di dropdown (lintas semua minggu bulan itu).
async function exportAllStores() {
  const btn = el('exportAllBtn');
  const original = btn.textContent;
  btn.textContent = 'Menyiapkan export...';
  btn.disabled = true;
  try {
    const allRows = [];
    for (const week of currentWeeks) {
      const q = query(collection(db, 'entries'), where('periodKey', '==', week.periodKey));
      const snap = await getDocs(q);
      snap.forEach(d => {
        const data = d.data();
        const store = stores.find(s => s.id === data.storeId);
        if (!store) return;
        const listVersion = resolveListVersion(versionsMeta, data, week.periodKey);
        const items = data.items || {};
        for (const sku of skuListFor(store, listVersion)) {
          const it = items[sku.barcode] || {};
          allRows.push({
            Toko: store.name,
            Area: store.area,
            ScopeChannel: store.scopeChannel,
            Periode: week.periodKey,
            MingguMulai: fmtShort(week.start),
            MingguSelesai: fmtShort(week.end),
            Flag: sku.flag || '',
            Barcode: sku.barcode,
            PCCode: sku.pcode || '',
            NamaProduk: sku.name,
            Stock_pcs: fieldValue(it.stock, sku.isi),
            Order_pcs: fieldValue(it.order, sku.isi),
            Masuk_pcs: fieldValue(it.masuk, sku.isi),
            Jual_pcs: fieldValue(it.jual, sku.isi),
            SudahKirim: data.submitted ? 'Ya' : 'Tidak',
            VersiDaftarSKU: listVersion,
            ...dtExportColumns(data, sku)
          });
        }
      });
    }
    if (!allRows.length) {
      alert('Belum ada data yang bisa di-export untuk bulan ini.');
      return;
    }
    downloadAsExcel(allRows, `rekap_semua_toko_${el('monthSel').value}.xlsx`, 'Rekap');
  } catch (err) {
    console.error('Gagal export semua toko:', err);
    alert('Gagal export: ' + (err.message || err));
  } finally {
    btn.textContent = original;
    btn.disabled = false;
  }
}

// monthSel menyimpan "YYYY-M" (bulan 0-based, tanpa nol di depan), sedangkan priceEntries
// (disimpan dari halaman Survei Harga) memakai periodKey bulanan "YYYY-MM" (1-based, 2 digit).
function monthlyPeriodKey() {
  const [y, m] = el('monthSel').value.split('-').map(Number);
  return `${y}-${String(m + 1).padStart(2, '0')}`;
}

// Baris 1 produk x 1 jenis harga (Unilever atau salah satu kompetitor) -- sama seperti
// appendPriceRows di harga.js, dipakai untuk export harga & kompetitor dari dashboard.
function appendPriceRows(rows, store, periodKey, key, it, meta, allCompetitors) {
  meta = meta || {};
  if (it.unileverPrice !== undefined && it.unileverPrice !== '' && it.unileverPrice !== null) {
    rows.push({
      Toko: store.name, Area: store.area, Channel: channelLabel(store.scopeSlug), Bulan: periodKey,
      Barcode: meta.barcode || key, PCCode: meta.pcode || '', NamaProduk: meta.name || '',
      Flag: meta.flag || 'Promo', Category: meta.category || '',
      JenisHarga: 'Unilever', NamaKompetitor: '', UkuranKemasanKompetitor: '',
      Harga: it.unileverPrice
    });
  }
  const compPrices = it.competitorPrices || {};
  for (const [cid, price] of Object.entries(compPrices)) {
    if (price === '' || price === undefined || price === null) continue;
    const c = (allCompetitors[meta.barcode || key] || {})[cid] || {};
    rows.push({
      Toko: store.name, Area: store.area, Channel: channelLabel(store.scopeSlug), Bulan: periodKey,
      Barcode: meta.barcode || key, PCCode: meta.pcode || '', NamaProduk: meta.name || '',
      Flag: meta.flag || 'Promo', Category: meta.category || '',
      JenisHarga: 'Kompetitor', NamaKompetitor: c.brand ? `${c.brand} - ${c.productName || ''}` : '', UkuranKemasanKompetitor: c.packSize || '',
      Harga: price
    });
  }
}

// Export data Survei Harga (harga toko + kompetitor) untuk bulan yang dipilih, dibatasi
// ke toko yang lolos filter dashboard (Channel/Area/Toko) dan SKU yang lolos filter
// Flag/Bisnis unit/Category -- supaya hasil export selalu sinkron dengan apa yang sedang
// dilihat di dashboard.
async function exportPriceData() {
  const btn = el('exportPriceBtn');
  const original = btn.textContent;
  btn.textContent = 'Menyiapkan export...';
  btn.disabled = true;
  try {
    const periodKey = monthlyPeriodKey();
    const allCompetitors = await getCompetitors();
    const byStore = await loadPriceMonth(periodKey);
    const narrowed = skuFilterNarrowed();
    const versionId = versionIdForPeriod(versionsMeta, `${periodKey}-01`);
    const rows = [];
    for (const store of activeStores()) {
      const pe = byStore[store.id];
      if (!pe) continue;
      const lookup = Object.fromEntries(skuListFor(store, versionId).map(s => [s.barcode, s]));
      for (const [key, it] of Object.entries(pe.items)) {
        const sku = lookup[key];
        if (sku) {
          if (skuPassesFilter(sku)) appendPriceRows(rows, store, periodKey, key, it, sku, allCompetitors);
        } else if (!narrowed) {
          // SKU Promo / produk tambahan manual: tidak punya flag/BU/category.
          const adhoc = {
            barcode: key.startsWith('PC-') ? null : key,
            pcode: key.startsWith('PC-') ? key.slice(3) : null,
            name: it.productName || `Produk (${key})`
          };
          appendPriceRows(rows, store, periodKey, key, it, adhoc, allCompetitors);
        }
      }
    }
    if (!rows.length) {
      alert('Belum ada data harga & kompetitor untuk bulan ini sesuai filter yang dipilih.');
      return;
    }
    downloadAsExcel(rows, `harga_kompetitor_${periodKey}.xlsx`, 'Harga');
  } catch (err) {
    console.error('Gagal export harga & kompetitor:', err);
    alert('Gagal export: ' + (err.message || err));
  } finally {
    btn.textContent = original;
    btn.disabled = false;
  }
}

function openOosModal(storeId, week) {
  const row = rowsByStoreId[storeId];
  if (!row) return;
  showOosModal({ store: row.store, week, oosDetail: row.oosDetail, dtAsOf: formatReportDate((distMetaByArea[stockKeyOf(row.store)] || {}).reportDate) });
}

init();
