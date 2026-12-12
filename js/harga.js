import { db, collection, query, where, getDocs, authReady } from './firebase-init.js';
import { pickAccount, storeIsAllowed, switchAccount } from './store-filter.js?v=3';
import { loadStores, loadSkuList, groupStoresByArea } from './store-data.js?v=2';
import { MONTHS_ID } from './weeks.js';
import { loadCompetitors, addCompetitor, updateCompetitor, loadPriceEntry, savePriceField, saveBulkPriceEntries, loadPromoSku, savePromoSku } from './harga-data.js';
import { supportsNativeBarcodeDetector, startNativeScan, stopNativeScan, startFallbackScan, stopFallbackScan } from './barcode-scan.js';
import { parsePromoWorkbook } from './promo-upload.js';
import { parsePriceWorkbook } from './price-upload.js';
import { setupStoreGate } from './store-gate.js?v=3';
import { downloadAsExcel } from './export-utils.js';

const TODAY = new Date();
const el = (id) => document.getElementById(id);
// Cek tipe dan ukuran berkas sebelum dibaca, supaya pengguna tidak menunggu lalu ditolak.
const MAX_XLSX_MB = 20;
function excelFileError(file) {
  if (!/\.(xlsx|xls)$/i.test(file.name)) return 'File harus Excel (.xlsx atau .xls). Pilih file lain.';
  if (file.size > MAX_XLSX_MB * 1024 * 1024) return `File terlalu besar (${(file.size / 1048576).toFixed(1)} MB). Batas ${MAX_XLSX_MB} MB.`;
  return '';
}

const FLAG_LABELS = { 'COTC': 'COTC', 'MARKET MAKING': 'Market making', 'NPD': 'NPD', 'BANDED': 'Banded' };
const FLAG_CLASS = { 'COTC': 'flag-cotc', 'MARKET MAKING': 'flag-market', 'NPD': 'flag-npd', 'BANDED': 'flag-banded' };

const CHANNEL_LABELS = { 'lmt-spm': 'LMT SPM', 'local-minis': 'LMT Local Minis', 'haba-dt': 'HABA' };

let stores = []; // semua toko yang boleh dilihat akun ini (sama seperti halaman input)
let storesByArea = {};
let allProducts = [];
let competitors = {}; // pcode -> {competitorId: {...}}
let currentEntry = {}; // pcode -> {unileverPrice, competitorPrices:{id:price}}
let currentStore = null;
let supervisorMode = false; // masuk tanpa toko: hanya Upload SKU Promo dan Export semua toko
let currentPeriodKey = null;
let searchText = '';
let flagFilter = 'all';
let hgSortOrder = 'asc';
let hgBuFilter = 'all';
let hgCategoryFilter = 'all';
let hgBrandFilter = 'all';
let saveTimers = {};
let openAddForm = null; // pcode yang sedang buka form tambah kompetitor
let editingCompetitor = null; // {pcode, competitorId} yang sedang diedit
let pendingPromoParse = null;
let pendingPriceParse = null;

function rp(n) {
  if (n === null || n === undefined || n === '') return '-';
  const num = Number(n);
  if (isNaN(num)) return '-';
  return 'Rp' + num.toLocaleString('id-ID');
}

// Kunci penyimpanan harga: pakai BARCODE (bukan PC Code) -- data harga dari toko
// biasanya per barcode/varian, sedangkan 1 PC Code kadang menaungi beberapa barcode
// sekaligus, jadi kalau dipakai kunci harga bisa salah gabung 2 varian jadi 1 harga.
// Fallback ke PC Code (dengan prefix) cuma untuk kasus langka produk tanpa barcode.
function priceKey(p) {
  return p.barcode || ('PC-' + p.pcode);
}

async function init() {
  await authReady;
  const { mapping } = await pickAccount();
  const allStores = await loadStores();
  // Survei harga tersedia untuk SEMUA toko (dulu cuma 10 toko EC BIG + Beauty), disaring sesuai
  // mapping akun yang dipilih (isMaster = semua toko). Pilihan toko: cari nama / Area -> Toko,
  // sama persis dengan halaman input.
  stores = allStores.filter(s => storeIsAllowed(s.id));
  storesByArea = groupStoresByArea(stores);
  const nameLabel = document.getElementById('loggedInAs');
  if (nameLabel) nameLabel.textContent = mapping ? (mapping.name + (mapping.isMaster ? ' (semua toko)' : '')) : 'Semua toko';
  const logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) logoutBtn.addEventListener('click', switchAccount);
  if (!stores.length) {
    document.querySelector('.app').innerHTML = '<div class="card" style="margin-top:40px;"><p>Akun ini belum ter-mapping ke toko mana pun. Hubungi admin.</p></div>';
    return;
  }
  competitors = await loadCompetitors();

  populateAreaSelect();
  populateStoreSelect(el('areaSel').value);
  populateMonthSelect();
  populateChannelSelect();
  renderFlagFilterChips();

  el('areaSel').addEventListener('change', () => { populateStoreSelect(el('areaSel').value); onStoreOrMonthChange(); });
  el('storeSearch').addEventListener('input', renderStoreSearchResults);
  el('storeSearch').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const first = el('storeSearchResults').querySelector('.store-search-item');
    if (first) { e.preventDefault(); pickStoreFromSearch(first.dataset.storeId); }
  });
  el('storeSel').addEventListener('change', onStoreOrMonthChange);
  el('monthSel').addEventListener('change', onStoreOrMonthChange);
  el('searchBox').addEventListener('input', (e) => { searchText = e.target.value; renderProductList(); });
  el('hgSortToggleBtn').addEventListener('click', () => {
    hgSortOrder = hgSortOrder === 'asc' ? 'desc' : 'asc';
    el('hgSortToggleBtn').innerHTML = hgSortOrder === 'asc'
      ? 'A-Z <span id="hgSortIcon">&#8595;</span>'
      : 'Z-A <span id="hgSortIcon">&#8593;</span>';
    renderProductList();
  });
  el('hgBuFilterSel').addEventListener('change', (e) => { hgBuFilter = e.target.value; renderProductList(); });
  el('hgCategoryFilterSel').addEventListener('change', (e) => { hgCategoryFilter = e.target.value; renderProductList(); });
  el('hgBrandFilterSel').addEventListener('change', (e) => { hgBrandFilter = e.target.value; renderProductList(); });
  el('scanBtn').addEventListener('click', openScanModal);
  el('scanCloseBtn').addEventListener('click', closeScanModal);
  el('promoFileInput').addEventListener('change', onPromoFileSelected);
  el('promoSaveBtn').addEventListener('click', onPromoSave);
  el('promoChannelSel').addEventListener('change', refreshPromoUploadInfo);
  el('priceFileInput').addEventListener('change', onPriceFileSelected);
  el('priceSaveBtn').addEventListener('click', onPriceUploadSave);
  el('exportStoreBtn').addEventListener('click', exportOneStorePrice);
  el('exportAllPriceBtn').addEventListener('click', exportAllStoresPrice);

  const gate = setupStoreGate({
    pageKey: 'harga', stores, channelLabel: slug => CHANNEL_LABELS[slug] || slug,
    onPick: s => { supervisorMode = false; el('supNote').hidden = true; return pickStoreFromSearch(s.id); },
    onSupervisor: enterSupervisor,
  });
  el('supPickBtn').addEventListener('click', () => gate.open());
  if (!(await gate.restore())) gate.open();
}

function populateChannelSelect() {
  el('promoChannelSel').innerHTML = Object.entries(CHANNEL_LABELS)
    .map(([slug, label]) => `<option value="${slug}">${label}</option>`).join('');
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

function populateAreaSelect() {
  const areas = Object.keys(storesByArea).sort();
  el('areaSel').innerHTML = areas.map(a => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
}

function populateStoreSelect(area) {
  const list = storesByArea[area] || [];
  el('storeSel').innerHTML = list.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
}

// Cari toko by nama di SEMUA area (bukan cuma dropdown). Pilih hasilnya = area + toko
// otomatis ikut berpindah.
function renderStoreSearchResults() {
  const q = el('storeSearch').value.trim().toLowerCase();
  const box = el('storeSearchResults');
  if (!q) { box.style.display = 'none'; box.innerHTML = ''; return; }
  const matches = stores.filter(s => s.name.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));
  const MAX = 30;
  box.innerHTML = matches.length
    ? matches.slice(0, MAX).map(s => `<button type="button" class="store-search-item" data-store-id="${esc(s.id)}"><span>${esc(s.name)}</span><small>${esc(s.area)}</small></button>`).join('')
      + (matches.length > MAX ? `<div class="store-search-empty">+${matches.length - MAX} toko lain, persempit pencarian.</div>` : '')
    : '<div class="store-search-empty">Toko tidak ditemukan.</div>';
  box.style.display = 'block';
  box.querySelectorAll('.store-search-item').forEach(btn => {
    btn.addEventListener('click', () => pickStoreFromSearch(btn.dataset.storeId));
  });
}

async function pickStoreFromSearch(storeId) {
  const store = stores.find(s => s.id === storeId);
  if (!store) return;
  el('areaSel').value = store.area;
  populateStoreSelect(store.area);
  el('storeSel').value = store.id;
  el('storeSearch').value = '';
  renderStoreSearchResults();
  await onStoreOrMonthChange();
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
    .map(o => `<option value="${o.y}-${String(o.m + 1).padStart(2, '0')}">${MONTHS_ID[o.m].slice(0, 3)} ${o.y}</option>`)
    .join('');
  el('monthSel').value = `${y}-${String(m + 1).padStart(2, '0')}`;
}

// Gabungkan SKU wajib scope toko itu (flag dipertahankan) dengan SKU Promo channel yang
// sama untuk bulan yang dipilih (flag=null, ditandai "Promo"). SKU wajib SELALU jadi acuan
// utama -- kalau ada tumpang tindih pcode, data SKU wajib yang menang, cuma RSP-nya
// dilengkapi dari data promo kalau ada.
function mergeProducts(wajibList, promoDoc) {
  const merged = {};
  for (const it of wajibList) {
    if (!it.pcode) continue;
    merged[it.pcode] = { pcode: it.pcode, barcode: it.barcode, name: it.name, flag: it.flag, isi: it.isi, rsp: null, brand: it.brand, bu: it.bu, category: it.category };
  }
  if (promoDoc && Array.isArray(promoDoc.items)) {
    for (const it of promoDoc.items) {
      if (merged[it.pcode]) {
        merged[it.pcode].rsp = it.rsp;
      } else {
        merged[it.pcode] = { pcode: it.pcode, barcode: it.barcode, name: it.name, flag: null, isi: null, rsp: it.rsp, brand: null, bu: null, category: null };
      }
    }
  }
  return Object.values(merged).sort((a, b) => a.name.localeCompare(b.name));
}

async function enterSupervisor() {
  supervisorMode = true;
  el('adminFold').open = true; // pekerjaan supervisor ada di export/upload, jangan tersembunyi
  currentPeriodKey = el('monthSel').value;
  el('supNote').hidden = false;
  await refreshPromoUploadInfo();
}

async function onStoreOrMonthChange() {
  if (supervisorMode) {
    // Tanpa toko: ganti bulan hanya mengubah periode SKU Promo dan Export.
    currentPeriodKey = el('monthSel').value;
    await refreshPromoUploadInfo();
    return;
  }
  currentStore = stores.find(s => s.id === el('storeSel').value);
  currentPeriodKey = el('monthSel').value; // format YYYY-MM
  if (!currentStore) return;
  el('scopeInfo').textContent = `Scope channel: ${currentStore.scopeChannel} (${currentStore.subChannel})`;

  const [wajibList, promoDoc, entry] = await Promise.all([
    loadSkuList(currentStore.scopeSlug),
    loadPromoSku(currentStore.scopeSlug, currentPeriodKey),
    loadPriceEntry(currentStore.id, currentPeriodKey)
  ]);
  allProducts = mergeProducts(wajibList, promoDoc);
  currentEntry = entry;

  // Produk ad-hoc (di luar SKU wajib/promo, ditambahkan lewat upload harga manual)
  // dimunculkan lagi dari data yang sudah tersimpan, pakai productName yang disimpan
  // bareng harganya waktu itu -- supaya tidak hilang begitu ganti toko/minggu lalu balik lagi.
  const knownKeys = new Set(allProducts.map(p => priceKey(p)));
  for (const [key, val] of Object.entries(currentEntry)) {
    if (knownKeys.has(key)) continue;
    allProducts.push({
      pcode: key.startsWith('PC-') ? key.slice(3) : null,
      barcode: key.startsWith('PC-') ? null : key,
      name: val.productName || `Produk (${key})`,
      flag: null,
      isi: null,
      rsp: null
    });
    knownKeys.add(key);
  }
  allProducts.sort((a, b) => a.name.localeCompare(b.name));
  populateHargaFilterDropdowns();
  hgBuFilter = 'all';
  hgCategoryFilter = 'all';
  hgBrandFilter = 'all';

  el('promoChannelSel').value = currentStore.scopeSlug;
  refreshPromoUploadInfo();
  el('priceUploadTargetLabel').textContent = `${currentStore.name}, ${MONTHS_ID[Number(currentPeriodKey.split('-')[1]) - 1]} ${currentPeriodKey.split('-')[0]}`;
  pendingPriceParse = null;
  el('priceFileInput').value = '';
  el('priceParsePreview').textContent = '';
  el('priceParseDetail').innerHTML = '';
  el('priceSaveBtn').disabled = true;
  renderProgress();
  renderProductList();
}

async function refreshPromoUploadInfo() {
  const scopeSlug = el('promoChannelSel').value;
  el('promoSaveBtn').disabled = true;
  el('promoParsePreview').textContent = '';
  pendingPromoParse = null;
  el('promoCurrentInfo').textContent = 'Memuat...';
  try {
    const promoDoc = await loadPromoSku(scopeSlug, currentPeriodKey);
    if (promoDoc) {
      const ts = promoDoc.uploadedAt && promoDoc.uploadedAt.toDate ? promoDoc.uploadedAt.toDate().toLocaleString('id-ID') : '-';
      el('promoCurrentInfo').textContent = `${CHANNEL_LABELS[scopeSlug]}: ${promoDoc.items.length} SKU promo untuk bulan ini. Terakhir upload: ${ts}.`;
    } else {
      el('promoCurrentInfo').textContent = `${CHANNEL_LABELS[scopeSlug]}: belum ada SKU Promo untuk bulan ini.`;
    }
  } catch (err) {
    console.error('Gagal memuat info SKU Promo:', err);
    el('promoCurrentInfo').textContent = 'Gagal memuat info SKU Promo.';
  }
}

function onPromoFileSelected(e) {
  const file = e.target.files[0];
  if (!file) return;
  const fileErr = excelFileError(file);
  if (fileErr) { pendingPromoParse = null; el('promoParsePreview').textContent = fileErr; el('promoSaveBtn').disabled = true; e.target.value = ''; return; }
  el('promoParsePreview').textContent = 'Membaca file...';
  el('promoSaveBtn').disabled = true;
  const reader = new FileReader();
  reader.onload = (ev) => {
    try {
      const { items, headerMissing } = parsePromoWorkbook(ev.target.result);
      if (headerMissing || !items.length) {
        el('promoParsePreview').textContent = 'Format file tidak dikenali. Pastikan ada kolom SKU Code Mapping, SKU Description Current, RSP.';
        return;
      }
      pendingPromoParse = { items, fileName: file.name };
      el('promoParsePreview').textContent = `${items.length} SKU promo terbaca, siap disimpan untuk channel ${CHANNEL_LABELS[el('promoChannelSel').value]}, ${MONTHS_ID[Number(currentPeriodKey.split('-')[1]) - 1]} ${currentPeriodKey.split('-')[0]}.`;
      el('promoSaveBtn').disabled = false;
    } catch (err) {
      console.error(err);
      el('promoParsePreview').textContent = 'Gagal membaca file.';
    }
  };
  reader.readAsArrayBuffer(file);
}

async function onPromoSave() {
  if (!pendingPromoParse) return;
  const scopeSlug = el('promoChannelSel').value;
  const btn = el('promoSaveBtn');
  btn.disabled = true;
  btn.textContent = 'Menyimpan...';
  try {
    await savePromoSku(scopeSlug, currentPeriodKey, pendingPromoParse.items, pendingPromoParse.fileName);
    showToast(`SKU Promo ${CHANNEL_LABELS[scopeSlug]} tersimpan (${pendingPromoParse.items.length} SKU).`, 'success');
    pendingPromoParse = null;
    el('promoFileInput').value = '';
    el('promoParsePreview').textContent = '';
    await refreshPromoUploadInfo();
    if (currentStore && currentStore.scopeSlug === scopeSlug) {
      await onStoreOrMonthChange();
    }
  } catch (err) {
    console.error('Gagal menyimpan SKU Promo:', err);
    showToast(`Gagal menyimpan (${err.code || err.message || 'error tidak diketahui'}).`, 'danger');
  } finally {
    btn.textContent = 'Simpan SKU Promo';
    btn.disabled = false;
  }
}

function renderProgress() {
  const total = allProducts.length;
  const filled = allProducts.filter(p => {
    const e = currentEntry[priceKey(p)];
    return e && e.unileverPrice !== undefined && e.unileverPrice !== '' && e.unileverPrice !== null;
  }).length;
  const pct = total ? Math.round((filled / total) * 100) : 0;
  el('progLabel').textContent = `${filled}/${total} harga terisi`;
  el('progPct').textContent = pct + '%';
  el('progBar').style.width = pct + '%';
}

function renderFlagFilterChips() {
  const flags = ['all', 'COTC', 'MARKET MAKING', 'NPD', 'BANDED', 'PROMO'];
  const labels = { all: 'Semua', PROMO: 'Promo (non-wajib)' };
  el('flagFilterRow').innerHTML = flags.map(f => {
    const label = labels[f] || FLAG_LABELS[f] || f;
    return `<button type="button" class="chip ${flagFilter === f ? 'active' : ''}" aria-pressed="${flagFilter === f}" data-flag="${f}">${label}</button>`;
  }).join('');
  el('flagFilterRow').querySelectorAll('.chip').forEach(chip => {
    chip.addEventListener('click', () => {
      flagFilter = chip.dataset.flag;
      el('flagFilterRow').querySelectorAll('.chip').forEach(c => { c.classList.toggle('active', c.dataset.flag === flagFilter); c.setAttribute('aria-pressed', String(c.dataset.flag === flagFilter)); });
      renderProductList();
    });
  });
}

function productBadge(p) {
  if (p.flag) return `<span class="badge ${FLAG_CLASS[p.flag] || 'flag-cotc'}">${FLAG_LABELS[p.flag] || p.flag}</span>`;
  return `<span class="badge flag-none">Promo (non-wajib)</span>`;
}

const GROUP_ORDER = ['COTC', 'MARKET MAKING', 'NPD', 'BANDED', 'TIDAK_WAJIB'];
const GROUP_LABELS = { 'COTC': 'COTC', 'MARKET MAKING': 'Market making', 'NPD': 'NPD', 'BANDED': 'Banded', 'TIDAK_WAJIB': 'Tidak wajib (Promo / dari upload)' };
let expandedGroups = {}; // groupKey -> bool, default collapsed

function productCardHtml(p) {
  const key = priceKey(p);
  const entry = currentEntry[key] || {};
  const unileverPrice = entry.unileverPrice ?? '';
  const compList = competitors[key] || {};
  const compIds = Object.keys(compList);

  const compHtml = compIds.map(cid => {
    const c = compList[cid];
    const price = (entry.competitorPrices || {})[cid] ?? '';
    const isEditing = editingCompetitor && editingCompetitor.key === key && editingCompetitor.competitorId === cid;
    if (isEditing) {
      return `
        <div class="competitor-item">
          <div class="competitor-form" data-edit-form-for="${key}" data-edit-competitor-id="${cid}">
            <label class="field-label">Brand kompetitor</label>
            <input type="text" class="comp-brand" value="${c.brand || ''}">
            <label class="field-label">Nama produk</label>
            <input type="text" class="comp-name" value="${c.productName || ''}">
            <label class="field-label">Ukuran kemasan (opsional)</label>
            <input type="text" class="comp-size" value="${c.packSize || ''}">
            <div style="display:flex; gap:6px;">
              <button type="button" class="comp-edit-cancel" style="flex:1;">Batal</button>
              <button type="button" class="comp-edit-save primary" style="flex:1;">Simpan koreksi</button>
            </div>
          </div>
        </div>
      `;
    }
    return `
      <div class="competitor-item">
        <div class="competitor-name-row">
          <p class="competitor-name">${c.brand} - ${c.productName}${c.packSize ? ' (' + c.packSize + ')' : ''}</p>
          <button type="button" class="competitor-edit-btn" data-edit-key="${key}" data-edit-cid="${cid}" title="Koreksi data kompetitor">Edit</button>
        </div>
        <div class="price-input-wrap">
          <span>Rp</span>
          <input type="number" min="0" data-key="${key}" data-kind="competitor" data-competitor-id="${cid}" value="${price}" placeholder="Harga di toko ini">
        </div>
      </div>
    `;
  }).join('');

  const formOpen = openAddForm === key;

  return `
    <div class="sku-item" data-key="${key}">
      <p class="sku-name">${p.name}</p>
      <p class="sku-code">${p.barcode || ''}${p.pcode ? ' &middot; PC ' + p.pcode : ''}</p>
      <div>${productBadge(p)}</div>
      ${p.rsp ? `<p class="rsp-note">RSP (saran harga jual): ${rp(p.rsp)}</p>` : ''}
      <div class="price-row">
        <div class="price-row-head"><label>Harga di toko ini (produk Unilever)</label></div>
        <div class="price-input-wrap">
          <span>Rp</span>
          <input type="number" min="0" data-key="${key}" data-kind="unilever" value="${unileverPrice}" placeholder="Harga jual di toko">
        </div>
      </div>
      <div class="competitor-section">
        ${compHtml}
        ${formOpen ? `
          <div class="competitor-form" data-form-for="${key}">
            <label class="field-label">Brand kompetitor</label>
            <input type="text" class="comp-brand" placeholder="Misal: Wardah, Formula, Daia">
            <label class="field-label">Nama produk</label>
            <input type="text" class="comp-name" placeholder="Nama produk kompetitor">
            <label class="field-label">Ukuran kemasan (opsional)</label>
            <input type="text" class="comp-size" placeholder="Misal: 190g">
            <div style="display:flex; gap:6px;">
              <button type="button" class="comp-cancel" style="flex:1;">Batal</button>
              <button type="button" class="comp-save primary" style="flex:1;">Simpan kompetitor</button>
            </div>
          </div>
        ` : `<button type="button" class="add-competitor-btn" data-open-for="${key}">+ Tambah kompetitor</button>`}
      </div>
    </div>
  `;
}

function groupKeyOf(p) {
  return p.flag && GROUP_LABELS[p.flag] ? p.flag : 'TIDAK_WAJIB';
}

function filledCountOf(list) {
  return list.filter(p => {
    const e = currentEntry[priceKey(p)];
    return e && e.unileverPrice !== undefined && e.unileverPrice !== '' && e.unileverPrice !== null;
  }).length;
}

function populateHargaFilterDropdowns() {
  const uniqueSorted = (key) => [...new Set(allProducts.map(p => p[key]).filter(Boolean))].sort();
  const buildOptions = (values, allLabel) =>
    `<option value="all">${allLabel}</option>` + values.map(v => `<option value="${v}">${v}</option>`).join('');
  el('hgBuFilterSel').innerHTML = buildOptions(uniqueSorted('bu'), 'Semua BU');
  el('hgCategoryFilterSel').innerHTML = buildOptions(uniqueSorted('category'), 'Semua Category');
  el('hgBrandFilterSel').innerHTML = buildOptions(uniqueSorted('brand'), 'Semua Brand');
}

function renderProductList() {
  const q = searchText.trim().toLowerCase();
  let filtered = allProducts.filter(p => {
    if (flagFilter === 'PROMO' && p.flag) return false;
    if (flagFilter !== 'all' && flagFilter !== 'PROMO' && p.flag !== flagFilter) return false;
    if (hgBuFilter !== 'all' && p.bu !== hgBuFilter) return false;
    if (hgCategoryFilter !== 'all' && p.category !== hgCategoryFilter) return false;
    if (hgBrandFilter !== 'all' && p.brand !== hgBrandFilter) return false;
    if (q && !p.name.toLowerCase().includes(q) && !(p.barcode || '').includes(q) && !(p.pcode || '').includes(q)) return false;
    return true;
  });
  filtered = filtered.sort((a, b) => hgSortOrder === 'asc' ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name));

  if (flagFilter !== 'all') {
    // Sudah tersaring ke 1 kategori lewat chip -- tampil flat, tidak perlu dikelompokkan lagi.
    el('productList').innerHTML = filtered.map(productCardHtml).join('')
      || '<p class="upload-status">Tidak ada produk yang cocok.</p>';
    wireProductListEvents();
    return;
  }

  // Tampilan "Semua": dikelompokkan per kategori, collapsed by default (produk bisa
  // ratusan/ribuan setelah upload harga manual menambah produk ad-hoc di luar SKU wajib).
  const groups = {};
  for (const p of filtered) {
    const g = groupKeyOf(p);
    if (!groups[g]) groups[g] = [];
    groups[g].push(p);
  }

  el('productList').innerHTML = GROUP_ORDER.filter(g => groups[g] && groups[g].length).map(g => {
    const list = groups[g];
    const filledN = filledCountOf(list);
    const isOpen = !!expandedGroups[g];
    return `
      <div class="product-group">
        <button type="button" class="promo-toggle product-group-toggle" data-group="${g}">
          <span>${GROUP_LABELS[g]} (${filledN}/${list.length} harga terisi)</span>
          <span class="product-group-icon ${isOpen ? 'open' : ''}">&#9656;</span>
        </button>
        <div class="product-group-body" data-group-body="${g}" style="display:${isOpen ? 'block' : 'none'}; margin-top:8px;">
          ${isOpen ? list.map(productCardHtml).join('') : ''}
        </div>
      </div>
    `;
  }).join('') || '<p class="upload-status">Tidak ada produk yang cocok.</p>';

  el('productList').querySelectorAll('.product-group-toggle').forEach(btn => {
    btn.addEventListener('click', () => {
      const g = btn.dataset.group;
      expandedGroups[g] = !expandedGroups[g];
      renderProductList();
    });
  });
  wireProductListEvents();
}

function wireProductListEvents() {
  el('productList').querySelectorAll('input[type=number]').forEach(inp => {
    inp.addEventListener('input', () => {
      const key = inp.dataset.key;
      const kind = inp.dataset.kind;
      if (!currentEntry[key]) currentEntry[key] = {};
      if (kind === 'unilever') {
        currentEntry[key].unileverPrice = inp.value;
        scheduleSave(key, 'unilever', null, inp.value);
      } else {
        const cid = inp.dataset.competitorId;
        if (!currentEntry[key].competitorPrices) currentEntry[key].competitorPrices = {};
        currentEntry[key].competitorPrices[cid] = inp.value;
        scheduleSave(key, 'competitor', cid, inp.value);
      }
      renderProgress();
    });
  });

  el('productList').querySelectorAll('[data-open-for]').forEach(btn => {
    btn.addEventListener('click', () => { openAddForm = btn.dataset.openFor; renderProductList(); });
  });
  el('productList').querySelectorAll('.comp-cancel').forEach(btn => {
    btn.addEventListener('click', () => { openAddForm = null; renderProductList(); });
  });
  el('productList').querySelectorAll('.comp-save').forEach(btn => {
    btn.addEventListener('click', async () => {
      const form = btn.closest('.competitor-form');
      const key = form.dataset.formFor;
      const brand = form.querySelector('.comp-brand').value.trim();
      const productName = form.querySelector('.comp-name').value.trim();
      const packSize = form.querySelector('.comp-size').value.trim();
      if (!brand || !productName) {
        showToast('Isi minimal brand dan nama produk kompetitor.', 'danger');
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Menyimpan...';
      try {
        const cid = await addCompetitor(key, { brand, productName, packSize });
        if (!competitors[key]) competitors[key] = {};
        competitors[key][cid] = { brand, productName, packSize };
        openAddForm = null;
        showToast(`Kompetitor "${brand}" ditambahkan -- langsung terlihat di semua toko lain.`, 'success');
        renderProductList();
      } catch (err) {
        console.error('Gagal menambah kompetitor:', err);
        showToast(`Gagal menyimpan kompetitor (${err.code || err.message || 'error tidak diketahui'}).`, 'danger');
        btn.disabled = false;
        btn.textContent = 'Simpan kompetitor';
      }
    });
  });

  el('productList').querySelectorAll('.competitor-edit-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      editingCompetitor = { key: btn.dataset.editKey, competitorId: btn.dataset.editCid };
      renderProductList();
    });
  });
  el('productList').querySelectorAll('.comp-edit-cancel').forEach(btn => {
    btn.addEventListener('click', () => { editingCompetitor = null; renderProductList(); });
  });
  el('productList').querySelectorAll('.comp-edit-save').forEach(btn => {
    btn.addEventListener('click', async () => {
      const form = btn.closest('.competitor-form');
      const key = form.dataset.editFormFor;
      const cid = form.dataset.editCompetitorId;
      const brand = form.querySelector('.comp-brand').value.trim();
      const productName = form.querySelector('.comp-name').value.trim();
      const packSize = form.querySelector('.comp-size').value.trim();
      if (!brand || !productName) {
        showToast('Isi minimal brand dan nama produk kompetitor.', 'danger');
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Menyimpan...';
      try {
        await updateCompetitor(key, cid, { brand, productName, packSize });
        competitors[key][cid] = { ...competitors[key][cid], brand, productName, packSize };
        editingCompetitor = null;
        showToast(`Data kompetitor "${brand}" dikoreksi -- langsung berubah di semua toko.`, 'success');
        renderProductList();
      } catch (err) {
        console.error('Gagal mengoreksi kompetitor:', err);
        showToast(`Gagal menyimpan koreksi (${err.code || err.message || 'error tidak diketahui'}).`, 'danger');
        btn.disabled = false;
        btn.textContent = 'Simpan koreksi';
      }
    });
  });
}

function scheduleSave(key, kind, competitorId, value) {
  const timerKey = `${key}__${kind}__${competitorId || ''}`;
  clearTimeout(saveTimers[timerKey]);
  saveTimers[timerKey] = setTimeout(async () => {
    try {
      await savePriceField(currentStore, currentPeriodKey, key, kind, competitorId, value);
    } catch (err) {
      console.error('Gagal menyimpan harga:', err);
      showToast(`Gagal menyimpan (${err.code || err.message || 'error tidak diketahui'}).`, 'danger');
    }
  }, 600);
}

let usingNativeScan = false;

async function openScanModal() {
  el('scanModal').classList.add('show');
  el('scanStatus').textContent = 'Meminta izin kamera...';
  el('scanVideo').style.display = 'none';
  el('scanFallbackContainer').innerHTML = '';

  usingNativeScan = supportsNativeBarcodeDetector();

  if (usingNativeScan) {
    el('scanVideo').style.display = 'block';
    await startNativeScan(el('scanVideo'), onBarcodeDetected, onScanError);
    el('scanStatus').textContent = 'Arahkan kamera ke barcode produk.';
  } else {
    el('scanStatus').textContent = 'Menyiapkan scanner (perangkat ini pakai mode kompatibilitas)...';
    await startFallbackScan('scanFallbackContainer', onBarcodeDetected, onScanError);
    el('scanStatus').textContent = 'Arahkan kamera ke barcode produk.';
  }
}

function closeScanModal() {
  el('scanModal').classList.remove('show');
  if (usingNativeScan) stopNativeScan(el('scanVideo'));
  else stopFallbackScan();
}

function onScanError(err) {
  console.error('Scan error:', err);
  el('scanStatus').textContent = 'Tidak bisa mengakses kamera. Pastikan izin kamera diaktifkan untuk situs ini.';
}

function onBarcodeDetected(rawValue) {
  closeScanModal();
  const barcode = String(rawValue).trim();
  const product = allProducts.find(p => p.barcode === barcode);
  if (!product) {
    showToast(`Barcode ${barcode} tidak ada di daftar produk survei harga.`, 'danger');
    return;
  }
  flagFilter = 'all';
  searchText = barcode;
  el('searchBox').value = barcode;
  renderFlagFilterChips();
  renderProductList();
  const card = document.querySelector(`.sku-item[data-key="${priceKey(product)}"]`);
  if (card) {
    card.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
    card.classList.add('flash-highlight');
    setTimeout(() => card.classList.remove('flash-highlight'), 1600);
  }
  showToast(`Ditemukan: ${product.name}`, 'success');
}

function onPriceFileSelected(e) {
  const file = e.target.files[0];
  if (!file) return;
  const fileErr = excelFileError(file);
  if (fileErr) { pendingPriceParse = null; el('priceParsePreview').textContent = fileErr; el('priceParseDetail').innerHTML = ''; el('priceSaveBtn').disabled = true; e.target.value = ''; return; }
  el('priceParsePreview').textContent = 'Membaca file...';
  el('priceParseDetail').innerHTML = '';
  el('priceSaveBtn').disabled = true;
  const reader = new FileReader();
  reader.onload = (ev) => {
    try {
      const { rows, headerMissing } = parsePriceWorkbook(ev.target.result);
      if (headerMissing) {
        el('priceParsePreview').textContent = 'Format file tidak dikenali. Pastikan ada kolom Barcode dan Harga.';
        return;
      }
      const result = processPriceRows(rows);
      pendingPriceParse = result;
      el('priceParsePreview').textContent = `${rows.length} baris dibaca untuk ${currentStore.name}: ${result.unileverCount} harga Unilever, ${result.competitorCount} harga kompetitor siap disimpan.`;
      let detail = '';
      if (result.adHocCount > 0) detail += `<p class="upload-status">${result.adHocCount} produk belum ada di daftar SKU wajib/promo toko ini -- otomatis ditambahkan sebagai produk tidak wajib.</p>`;
      if (result.tokoFilteredOut > 0) detail += `<p class="upload-status">${result.tokoFilteredOut} baris diabaikan karena kolom Toko tidak cocok dengan toko yang sedang dipilih.</p>`;
      if (result.unmatchedCompetitor > 0) detail += `<p class="upload-status">${result.unmatchedCompetitor} baris kompetitor diabaikan, nama kompetitornya belum terdaftar untuk produk itu (tambah dulu lewat "+ Tambah kompetitor" di daftar produk).</p>`;
      if (result.invalidRow > 0) detail += `<p class="upload-status">${result.invalidRow} baris diabaikan, tidak ada Barcode maupun PCCode.</p>`;
      el('priceParseDetail').innerHTML = detail;
      el('priceSaveBtn').disabled = (result.unileverCount + result.competitorCount) === 0;
    } catch (err) {
      console.error(err);
      el('priceParsePreview').textContent = 'Gagal membaca file.';
    }
  };
  reader.readAsArrayBuffer(file);
}

// Cocokkan baris mentah ke produk toko ini (by Barcode). Kalau barcode-nya BELUM ada di
// daftar produk toko ini (di luar SKU wajib/promo), produk itu tetap DITERIMA -- otomatis
// ditambahkan sebagai produk "tidak wajib" (flag=null, sama seperti SKU Promo), supaya
// survei harga bisa mencakup produk apa saja yang memang dilaporkan tokonya, bukan cuma
// yang sudah resmi terdaftar. NamaProduk dari file disimpan bareng harganya supaya
// produk ad-hoc ini tetap "nempel" walau halaman di-reload nanti.
function processPriceRows(rows) {
  const lookup = Object.fromEntries(allProducts.map(p => [priceKey(p), p]));
  const newProducts = [];
  const itemsMap = {};
  let unileverCount = 0, competitorCount = 0, adHocCount = 0, unmatchedCompetitor = 0, tokoFilteredOut = 0, invalidRow = 0;

  for (const row of rows) {
    if (row.toko) {
      const matches = row.toko.toLowerCase() === currentStore.name.toLowerCase() || row.toko === currentStore.id;
      if (!matches) { tokoFilteredOut++; continue; }
    }
    const key = row.barcode || (row.pcode ? 'PC-' + row.pcode : null);
    if (!key) { invalidRow++; continue; }

    let product = lookup[key];
    if (!product) {
      product = {
        pcode: row.pcode || null,
        barcode: row.barcode || null,
        name: row.namaProduk || `Produk (${key})`,
        flag: null,
        isi: null,
        rsp: null
      };
      lookup[key] = product;
      newProducts.push(product);
      adHocCount++;
    }
    if (!itemsMap[key]) itemsMap[key] = { productName: product.name };

    if (row.jenis === 'unilever') {
      itemsMap[key].unileverPrice = row.harga;
      unileverCount++;
    } else {
      const compList = competitors[key] || {};
      const targetName = row.namaKompetitor.toLowerCase();
      const cid = Object.keys(compList).find(id => {
        const c = compList[id];
        return `${c.brand} - ${c.productName}`.toLowerCase() === targetName || c.brand.toLowerCase() === targetName;
      });
      if (!cid) { unmatchedCompetitor++; continue; }
      if (!itemsMap[key].competitorPrices) itemsMap[key].competitorPrices = {};
      itemsMap[key].competitorPrices[cid] = row.harga;
      competitorCount++;
    }
  }
  return { itemsMap, newProducts, unileverCount, competitorCount, adHocCount, unmatchedCompetitor, tokoFilteredOut, invalidRow };
}

async function onPriceUploadSave() {
  if (!pendingPriceParse) return;
  const btn = el('priceSaveBtn');
  const original = btn.textContent;
  btn.textContent = 'Menyimpan...';
  btn.disabled = true;
  try {
    await saveBulkPriceEntries(currentStore, currentPeriodKey, pendingPriceParse.itemsMap);
    // Produk baru (di luar SKU wajib/promo) langsung masuk daftar tampilan tanpa perlu reload
    if (pendingPriceParse.newProducts.length) {
      allProducts = allProducts.concat(pendingPriceParse.newProducts).sort((a, b) => a.name.localeCompare(b.name));
    }
    // Update tampilan lokal supaya langsung kelihatan tanpa perlu reload
    for (const [key, val] of Object.entries(pendingPriceParse.itemsMap)) {
      if (!currentEntry[key]) currentEntry[key] = {};
      if (val.unileverPrice !== undefined) currentEntry[key].unileverPrice = val.unileverPrice;
      if (val.competitorPrices) {
        if (!currentEntry[key].competitorPrices) currentEntry[key].competitorPrices = {};
        Object.assign(currentEntry[key].competitorPrices, val.competitorPrices);
      }
    }
    showToast(`Harga dari file berhasil disimpan (${pendingPriceParse.unileverCount + pendingPriceParse.competitorCount} entri, ${pendingPriceParse.newProducts.length} produk baru).`, 'success');
    pendingPriceParse = null;
    el('priceFileInput').value = '';
    el('priceParsePreview').textContent = '';
    el('priceParseDetail').innerHTML = '';
    renderProgress();
    renderProductList();
  } catch (err) {
    console.error('Gagal menyimpan harga dari file:', err);
    showToast(`Gagal menyimpan (${err.code || err.message || 'error tidak diketahui'}).`, 'danger');
  } finally {
    btn.textContent = original;
    btn.disabled = false;
  }
}

let toastTimer;
function showToast(message, type) {
  const t = el('toast');
  t.textContent = message;
  t.className = 'toast show' + (type ? ' ' + type : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.classList.remove('show'); }, 3200);
}

// Export 1 toko: SEMUA bulan yang pernah diisi. Nama/flag/RSP produk dicocokkan dari
// daftar produk yang sedang termuat (allProducts) -- untuk SKU wajib selalu akurat,
// untuk SKU promo dari bulan LAIN yang sudah beda daftar promo-nya bisa kosong namanya
// (PC Code tetap ada sebagai identitas).
async function exportOneStorePrice() {
  if (!currentStore) return;
  const btn = el('exportStoreBtn');
  const original = btn.textContent;
  btn.textContent = 'Menyiapkan...';
  btn.disabled = true;
  try {
    const lookup = Object.fromEntries(allProducts.map(p => [priceKey(p), p]));
    const q = query(collection(db, 'priceEntries'), where('storeId', '==', currentStore.id));
    const snap = await getDocs(q);
    const rows = [];
    snap.forEach(d => {
      const data = d.data();
      const items = data.items || {};
      for (const [key, it] of Object.entries(items)) {
        appendPriceRows(rows, currentStore, data.periodKey, key, it, lookup[key]);
      }
    });
    if (!rows.length) {
      alert(`Belum ada data harga untuk ${currentStore.name}.`);
      return;
    }
    downloadAsExcel(rows, `survei_harga_${currentStore.name.replace(/[^a-z0-9]+/gi, '_')}.xlsx`, 'Survei Harga');
  } catch (err) {
    console.error('Gagal export survei harga toko:', err);
    alert('Gagal export: ' + (err.message || err));
  } finally {
    btn.textContent = original;
    btn.disabled = false;
  }
}

// Export semua toko yang boleh dilihat akun ini: cuma untuk bulan yang sedang dipilih.
async function exportAllStoresPrice() {
  const btn = el('exportAllPriceBtn');
  const original = btn.textContent;
  btn.textContent = 'Menyiapkan...';
  btn.disabled = true;
  try {
    const q = query(collection(db, 'priceEntries'), where('periodKey', '==', currentPeriodKey));
    const snap = await getDocs(q);
    const rows = [];
    const lookupCache = {};
    for (const d of snap.docs) {
      const data = d.data();
      const store = stores.find(s => s.id === data.storeId);
      if (!store) continue;
      if (!lookupCache[store.scopeSlug]) {
        const wajib = await loadSkuList(store.scopeSlug);
        const promoDoc = await loadPromoSku(store.scopeSlug, currentPeriodKey);
        lookupCache[store.scopeSlug] = mergeProducts(wajib, promoDoc);
      }
      const lookup = Object.fromEntries(lookupCache[store.scopeSlug].map(p => [priceKey(p), p]));
      const items = data.items || {};
      for (const [key, it] of Object.entries(items)) {
        appendPriceRows(rows, store, data.periodKey, key, it, lookup[key]);
      }
    }
    if (!rows.length) {
      alert('Belum ada data harga untuk bulan ini.');
      return;
    }
    downloadAsExcel(rows, `survei_harga_semua_toko_${currentPeriodKey}.xlsx`, 'Survei Harga');
  } catch (err) {
    console.error('Gagal export survei harga semua toko:', err);
    alert('Gagal export: ' + (err.message || err));
  } finally {
    btn.textContent = original;
    btn.disabled = false;
  }
}

// Tambahkan baris mentah (1 baris per harga -- Unilever atau tiap kompetitor) ke array rows.
function appendPriceRows(rows, store, periodKey, key, it, meta) {
  meta = meta || {};
  if (it.unileverPrice !== undefined && it.unileverPrice !== '' && it.unileverPrice !== null) {
    rows.push({
      Toko: store.name, Area: store.area, Bulan: periodKey,
      Barcode: meta.barcode || key, PCCode: meta.pcode || '', NamaProduk: meta.name || '',
      Flag: meta.flag || 'Promo', RSP: meta.rsp || '',
      JenisHarga: 'Unilever', NamaKompetitor: '', UkuranKemasanKompetitor: '',
      Harga: it.unileverPrice
    });
  }
  const compPrices = it.competitorPrices || {};
  for (const [cid, price] of Object.entries(compPrices)) {
    if (price === '' || price === undefined || price === null) continue;
    const c = (competitors[key] || {})[cid] || {};
    rows.push({
      Toko: store.name, Area: store.area, Bulan: periodKey,
      Barcode: meta.barcode || key, PCCode: meta.pcode || '', NamaProduk: meta.name || '',
      Flag: meta.flag || 'Promo', RSP: meta.rsp || '',
      JenisHarga: 'Kompetitor', NamaKompetitor: c.brand ? `${c.brand} - ${c.productName || ''}` : '', UkuranKemasanKompetitor: c.packSize || '',
      Harga: price
    });
  }
}

init();
