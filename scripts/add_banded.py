"""
Tambah SKU Banded ke versi daftar SKU wajib (flag BANDED), tanpa file SKU Audit.

SKU Banded = paket bundel (twin pack, value pack, "6X(2X800G)") yang dipantau KPI Banded Monitoring Harian.
Daftarnya sama untuk semua toko di satu channel (LMT SPM dan Local Minis), jadi tidak ada di file SKU Audit.
Skrip ini memakai versi terbaru sebagai dasar, menambahkan SKU di data/banded-sku.json ke tiap toko di channel
yang disebut, lalu menyimpannya sebagai versi baru supaya minggu yang sudah terisi tidak berubah.

SKU banded yang sudah ada di daftar toko (cocok barcode, PC Code atau SKU Code) tidak ditambah dua kali:
flagnya diganti menjadi BANDED (satu SKU hanya punya satu flag).

Jalankan dari folder app:
  python3 scripts/add_banded.py --id v3 --label "SKU Banded SPM dan Local Minis" \
      --effective 2026-11-16 --updated 2026-11-20

Format data/banded-sku.json: [{pcode, barcode, name, isi, brand, bu, category, channels: ["lmt-spm","local-minis"]}]
"""
import argparse
import json
import pathlib
import sys
from collections import Counter

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from build_versions import DATA, VER_DIR, dump, pack

FLAG = 'BANDED'


def find_existing(scope_list, item):
    """SKU di daftar scope yang sama dengan SKU banded ini (barcode, PC Code atau salah satu SKU Code)."""
    for sku in scope_list:
        own = {str(sku.get('pcode') or '')} | {str(c['code']) for c in sku.get('codes') or []}
        if sku['barcode'] == item['barcode'] or item['pcode'] in own:
            return sku
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--id', required=True)
    ap.add_argument('--label', required=True)
    ap.add_argument('--effective', required=True, help='tanggal berlaku YYYY-MM-DD')
    ap.add_argument('--updated', required=True)
    ap.add_argument('--banded', default=str(DATA / 'banded-sku.json'))
    a = ap.parse_args()

    meta = json.loads((DATA / 'versions.json').read_text())
    base_meta = [v for v in meta['versions'] if v['id'] != a.id and v['effectiveFrom'] < a.effective][-1]
    base = json.loads((VER_DIR / f"{base_meta['id']}.json").read_text())
    banded = json.loads(open(a.banded).read())

    skus = {slug: [dict(s) for s in lst] for slug, lst in base['skus'].items()}
    items = {st['id']: dict(base['sets'][base['storeSet'][st['id']]]) for st in base['stores']}
    added, flagged = Counter(), []
    for it in banded:
        for slug in it['channels']:
            sku = find_existing(skus[slug], it)
            if sku is None:
                sku = {'barcode': it['barcode'], 'pcode': it['pcode'], 'isi': it['isi'], 'name': it['name'],
                       'brand': it['brand'], 'bu': it['bu'], 'category': it['category'],
                       'codes': [{'code': it['pcode'], 'name': it['name'], 'isi': it['isi'], 'status': 'Active'}]}
                skus[slug].append(sku)
                added[slug] += 1
            else:
                flagged.append((slug, sku['barcode'], sku['name'], sku.get('flag')))
            sku['flag'] = FLAG
            for st in base['stores']:
                if st['scopeSlug'] == slug:
                    items[st['id']][sku['barcode']] = FLAG

    sets, store_set = pack(base['stores'], skus, items)
    version = {'id': a.id, 'stores': base['stores'], 'skus': skus, 'sets': sets, 'storeSet': store_set}
    dump(VER_DIR / f'{a.id}.json', version)

    changes = {'vsVersion': base_meta['id'], 'tokoBaru': [], 'tokoHilang': [], 'skuDihapus': [],
               'skuBaru': [], 'flagBerubah': []}
    prev_items = {st['id']: base['sets'][base['storeSet'][st['id']]] for st in base['stores']}
    names = {x['barcode']: x['name'] for lst in skus.values() for x in lst}
    cnt_new, cnt_flag = Counter(), {}
    for sid, cur in items.items():
        for b, f in cur.items():
            if b not in prev_items[sid]:
                cnt_new[b] += 1
            elif prev_items[sid][b] != f:
                cnt_flag.setdefault(b, Counter())[f'{prev_items[sid][b]} -> {f}'] += 1
    changes['skuBaru'] = [{'barcode': b, 'name': names.get(b, ''), 'toko': n} for b, n in cnt_new.most_common()]
    changes['flagBerubah'] = [{'barcode': b, 'name': names.get(b, ''), 'perubahan': dict(c)} for b, c in cnt_flag.items()]

    entry = {'id': a.id, 'label': a.label, 'effectiveFrom': a.effective, 'updatedAt': a.updated,
             'file': f'data/ver/{a.id}.json',
             'summary': {'toko': len(base['stores']),
                         'tokoPerChannel': dict(Counter(st['scopeSlug'] for st in base['stores'])),
                         'skuPerFlag': dict(Counter(f for it_ in items.values() for f in it_.values())),
                         'skuUnikPerChannel': {slug: len(lst) for slug, lst in skus.items()}},
             'changes': changes}
    versions = [v for v in meta['versions'] if v['id'] != a.id] + [entry]
    dump(DATA / 'versions.json', {'versions': sorted(versions, key=lambda v: v['effectiveFrom'])})

    print(f"{a.id} (dasar {base_meta['id']}): SKU baru {dict(added)}, flag diganti jadi BANDED:")
    for row in flagged:
        print('  ', row)
    print('skuPerFlag', entry['summary']['skuPerFlag'])


if __name__ == '__main__':
    main()
