# FTI Assistant — Universitas Merdeka Malang

Asisten informasi FTI UNMER (`FTI_Assist.html`) yang **seluruh isinya berasal dari situs resmi**:
**fti.unmer.ac.id** (prioritas), **pmb.unmer.ac.id**, dan **unmer.ac.id**. Tidak ada data yang ditulis
manual di halaman. Hero, kartu informasi, kontak, dan jawaban chat semuanya dirender dari `data/kb.json`.

## Cara kerja

```
GitHub Actions (2× sehari)
   └─ scripts/update-kb.mjs
        ├─ fti.unmer.ac.id  WordPress REST API: semua halaman (prodi, beasiswa, kalender, kontak, …) + berita
        ├─ unmer.ac.id      WordPress REST API: berita terbaru, kategori FTI, pencarian topik PMB/biaya/beasiswa
        ├─ pmb.unmer.ac.id  halaman menu (FAQ, alur, kuota, info terbaru) + form resmi:
        │                   biaya S1 SI & S1 TI (periode tarif terbaru), jadwal 5 jalur S1
        └─ tulis data/kb.json + data/kb.js  → di-commit hanya jika berubah
FTI_Assist.html
   ├─ hero: status PMB & tahun akademik, jumlah prodi/dosen/tendik/doktor, akreditasi institusi
   ├─ kartu: Program Studi, Biaya, Jadwal & Jalur, Beasiswa, Cara Daftar, Akreditasi,
   │         Kalender Akademik, Kuota, Kontak, Berita Terbaru — masing-masing bertautan ke sumbernya
   └─ chat: deteksi topik → cuplikan terfokus dari halaman sumber (+ tautan),
            pencarian teks di seluruh data, dan "berita terbaru"
```

Sumber yang gagal atau diblokir **tidak menghapus data lama**: datanya dipertahankan dan ditandai "data lama".

## ⚠️ Kendala saat ini: Cloudflare

Pada pengecekan 15 Desember 2026, semua situs UNMER (fti, unmer, pmb) memasang
**Cloudflare challenge** (`cf-mitigated: challenge`, halaman "Just a moment..."). Akibatnya semua
akses otomatis ditolak (403), termasuk RSS, sitemap, dan REST API. Updater ini **tidak** mencoba
menembus proteksi tersebut. Ada dua cara resmi supaya sinkronisasi berjalan:

**A. Whitelist dengan header rahasia (disarankan).** Minta admin TI/Cloudflare UNMER membuat
*WAF Custom Rule*:

- Expression: `any(http.request.headers["x-fti-assist-key"][*] eq "<NILAI-RAHASIA>")`
- Action: **Skip**: *All remaining custom rules*, *Security Level*, *Browser Integrity Check*,
  *Super Bot Fight Mode* (kalau tersedia di paketnya)

Lalu di repo GitHub buka **Settings → Secrets and variables → Actions** dan tambahkan:

| Secret | Nilai |
|---|---|
| `KB_AUTH_HEADER_NAME` | `X-FTI-Assist-Key` |
| `KB_AUTH_HEADER_VALUE` | `<NILAI-RAHASIA>` yang sama |

> Catatan: *Bot Fight Mode* versi gratis tidak bisa di-skip lewat custom rule. Kalau fitur itu
> yang aktif, admin perlu mematikannya atau memakai opsi B.

**B. Whitelist IP.** Jalankan updater dari server kampus (cron / GitHub self-hosted runner) yang
IP-nya diizinkan lewat *IP Access Rules* Cloudflare.

Selama belum di-whitelist, sinkronisasi terjadwal akan gagal (diblokir) tetapi **data terakhir tetap
dipakai** dan panel "Status Sinkronisasi" menandainya "memakai data terakhir".

### Mengisi data dari browser (cache)

Data awal di `data/` (15 Des 2026) diambil sekali lewat browser biasa: respons halaman/API
disimpan ke `cache.json`, lalu diproses dengan updater yang sama:

```bash
KB_CACHE_DIR=/path/ke/cache node scripts/update-kb.mjs
```

URL yang ada di `cache.json` dipakai tanpa request; URL yang masih diblokir dicatat di
`misses.json`. Untuk POST form kuncinya berbentuk `POST <url> <field terurut>`.

## Menjalankan

```bash
node scripts/update-kb.mjs          # sinkronisasi manual (Node ≥ 20, tanpa npm install)
npx serve .                         # buka http://localhost:3000/FTI_Assist.html
```

Membuka `FTI_Assist.html` langsung dari Finder juga bisa (memakai `data/kb.js`).

### Opsi updater (environment variable)

| Variabel | Default | Fungsi |
|---|---|---|
| `KB_SEEDS` | `https://fti.unmer.ac.id,https://unmer.ac.id,https://pmb.unmer.ac.id` | Sumber data; yang pertama = prioritas |
| `KB_DISCOVER` | `0` | `1` = ikut proses subdomain `*.unmer.ac.id` yang ditemukan (default mati) |
| `KB_DOMAIN` / `KB_MAX_HOSTS` | `unmer.ac.id` / `40` | Untuk `KB_DISCOVER=1` |
| `KB_MAX_ITEMS` | `800` | Batas jumlah item di `kb.json` |
| `KB_FOCUS_CATEGORY` | `fakultas-teknologi-informasi` | Kategori WP yang diprioritaskan di host lain |
| `KB_CRTSH` | `0` | `1` = (dengan `KB_DISCOVER=1`) cari subdomain juga via crt.sh |
| `KB_CACHE_DIR` | – | Folder `cache.json`/`misses.json` (lihat di atas) |
| `KB_AUTH_HEADER_NAME` / `KB_AUTH_HEADER_VALUE` | – | Header whitelist (lihat di atas) |

Updater keluar dengan kode `1` bila host prioritas (fti.unmer.ac.id) gagal, sehingga GitHub
mengirim notifikasi kegagalan workflow.

## Deploy

1. Push folder ini ke repo GitHub. Workflow `.github/workflows/update-kb.yml` otomatis berjalan
   pukul 00:00 dan 12:00 WIB, atau bisa dijalankan manual lewat tab **Actions → Run workflow**.
2. Hubungkan repo ke **Vercel** (tanpa build step) atau aktifkan **GitHub Pages**. Setiap commit
   data dari workflow akan memicu deploy ulang. `vercel.json` mengarahkan `/` ke `FTI_Assist.html`.
