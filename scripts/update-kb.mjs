#!/usr/bin/env node
/**
 * FTI Assistant — updater knowledge base
 * ---------------------------------------
 * Mengambil konten terbaru dari situs resmi fti.unmer.ac.id (prioritas),
 * unmer.ac.id, dan pmb.unmer.ac.id, lalu menulis:
 *   data/kb.json  → dibaca FTI_Assist.html saat di-hosting (http/https)
 *   data/kb.js    → dibaca FTI_Assist.html saat dibuka langsung (file://)
 *
 * Cara kerja per host:
 *   1. Hormati robots.txt.
 *   2. Coba WordPress REST API (/wp-json/wp/v2/posts & pages) → berita + halaman.
 *   3. Ambil halaman depan (+ halaman menu untuk situs non-WordPress seperti pmb).
 *   4. Host yang gagal/diblokir TIDAK menghapus data lama; data lama dipertahankan
 *      dan ditandai "stale".
 *
 * Tanpa dependency. Butuh Node >= 20.
 *
 * Variabel lingkungan (semua opsional):
 *   KB_SEEDS              daftar sumber, dipisah koma (host pertama = prioritas)
 *   KB_DISCOVER=1         ikut proses subdomain *.KB_DOMAIN yang ditemukan (default: mati)
 *   KB_DOMAIN             domain induk untuk penemuan subdomain (default unmer.ac.id)
 *   KB_FOCUS_CATEGORY     slug kategori WP yang diprioritaskan di host lain
 *   KB_MAX_HOSTS          batas jumlah host yang diproses (default 40)
 *   KB_MAX_ITEMS          batas jumlah item di output (default 800)
 *   KB_CRTSH=1            (dengan KB_DISCOVER=1) cari subdomain juga via crt.sh
 *   KB_AUTH_HEADER_NAME   header rahasia untuk aturan whitelist Cloudflare/WAF
 *   KB_AUTH_HEADER_VALUE  nilai header rahasia tersebut
 *   KB_USER_AGENT         override User-Agent
 *   KB_OUT_DIR            folder output (default ./data)
 *   KB_TOPIC_QUERIES      kata kunci pencarian WP per topik untuk host non-prioritas
 *   KB_CACHE_DIR          folder cache respons (cache.json). URL yang ada di cache dipakai
 *                         tanpa request; URL yang diblokir dicatat di misses.json.
 *                         Dipakai untuk mengisi data awal dari ekspor browser biasa.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const E = process.env;
const OUT_DIR = path.resolve(ROOT, E.KB_OUT_DIR || 'data');
const OUT_JSON = path.join(OUT_DIR, 'kb.json');
const OUT_JS = path.join(OUT_DIR, 'kb.js');

const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };
const list = s => String(s).split(',').map(x => x.trim()).filter(Boolean);
const toOrigin = u => new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).origin;

const DOMAIN = (E.KB_DOMAIN || 'unmer.ac.id').toLowerCase();
const SEEDS = list(E.KB_SEEDS || 'https://fti.unmer.ac.id,https://unmer.ac.id,https://pmb.unmer.ac.id').map(toOrigin);
const PRIORITY = SEEDS[0];
const FOCUS_CATEGORY = E.KB_FOCUS_CATEGORY ?? 'fakultas-teknologi-informasi';
const MAX_HOSTS = int(E.KB_MAX_HOSTS, 40);
const MAX_ITEMS = int(E.KB_MAX_ITEMS, 800);
const CONCURRENCY = int(E.KB_CONCURRENCY, 3);
const TIMEOUT = int(E.KB_TIMEOUT_MS, 20000);
const DISCOVER = E.KB_DISCOVER === '1';
const USE_CRTSH = DISCOVER && E.KB_CRTSH === '1';
const UA = E.KB_USER_AGENT || 'FTI-Assist-Updater/1.0 (+https://fti.unmer.ac.id; sinkronisasi knowledge base)';
const EXTRA_HEADERS = E.KB_AUTH_HEADER_NAME && E.KB_AUTH_HEADER_VALUE
  ? { [E.KB_AUTH_HEADER_NAME]: E.KB_AUTH_HEADER_VALUE } : {};

const LIMITS = {
  priority: { posts: 100, pages: 60, text: 3000, subpages: 20 },
  other:    { posts: 20,  pages: 10, text: 3000, subpages: 10 },  // host awal lain (unmer, pmb)
  sub:      { posts: 10,  pages: 5,  text: 1200, subpages: 0 },   // subdomain hasil penemuan
};
const TOPIC_QUERIES = list(E.KB_TOPIC_QUERIES ||
  'pendaftaran mahasiswa baru,jalur pendaftaran,biaya pendidikan,beasiswa,kalender akademik,akreditasi,fasilitas,teknologi informasi,sistem informasi');
// Form pencarian di pmb.unmer.ac.id (biaya per prodi & jadwal per jalur).
// "$first:<name>" = pakai opsi pertama (periode terbaru) dari <select name=...> di halaman form.
const FORM_SOURCES = {
  'pmb.unmer.ac.id': [
    ...[['110172', 'S1 Sistem Informasi'], ['110173', 'S1 Teknologi Informasi']].map(([kode, nama]) => ({
      page: '/education-costs', topic: 'biaya', fti: true, startAfter: 'Rincian Tagihan UNMER Malang',
      title: `Biaya Pendidikan ${nama}`,
      fields: { kodeunit: kode, jalurpenerimaan: 'Tes', periode: '$first:periode' },
    })),
    ...['Undangan', 'Prestasi Akademik', 'Prestasi Non Akad', 'Non Tes', 'Tes'].map(jalur => ({
      page: '/schedule', topic: 'jadwal', startAfter: 'Pilih jalur',
      title: `Jadwal & Ketentuan PMB — Jalur ${jalur}`,
      fields: { jlr: jalur, jadwal: 'jadwal', periode: 'periode' },
    })),
  ],
};
const CACHE_DIR = E.KB_CACHE_DIR ? path.resolve(E.KB_CACHE_DIR) : null;
let CACHE = null;
const MISSES = new Set();
const WP_FIELDS = 'id,date,modified,link,title,excerpt,content';
// Subdomain infrastruktur yang tidak berisi konten publik.
const SKIP_HOST = /^(www\d*|mail|webmail|smtp|imap|pop3?|mx\d*|ns\d*|dns\d*|ftp|sftp|cpanel|whm|webdisk|autodiscover|autoconfig|cpcalendars|cpcontacts|vpn|proxy|remote)\./i;
const FTI_RE = /\b(FTI|Fakultas Teknologi Informasi|Sistem Informasi)\b/i;

/* ---------- util teks ---------- */
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', laquo: '«', raquo: '»', copy: '©', reg: '®', bull: '•', middot: '·' };
function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, c) => {
    if (c[0] === '#') {
      const n = /^#x/i.test(c) ? parseInt(c.slice(2), 16) : parseInt(c.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return NAMED[c.toLowerCase()] ?? m;
  });
}
function toText(html = '') {
  return decode(String(html)
    .replace(/<(script|style|noscript|svg|iframe|template|select|button)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|article|header|footer)>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n[\s]*/g, '\n')
    .trim();
}
const clip = (s, n) => { s = s || ''; return s.length <= n ? s : s.slice(0, n).replace(/\s+\S*$/, '') + '…'; };
const sha = s => createHash('sha1').update(s).digest('hex');

/* ---------- HTTP ---------- */
async function get(url, accept = 'text/html,application/xhtml+xml,*/*;q=0.8') {
  const c = CACHE?.[url];
  if (c) return { ok: c.status >= 200 && c.status < 300, status: c.status, blocked: false, body: c.body || '', type: c.type || '', cached: true };
  const r = await fetchUrl(url, accept);
  if (CACHE_DIR && r.blocked) MISSES.add(url);
  return r;
}
async function fetchUrl(url, accept) {
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'id,en;q=0.8', ...EXTRA_HEADERS },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const body = await r.text();
    const blocked = r.headers.get('cf-mitigated') === 'challenge' ||
      ([403, 429, 503].includes(r.status) && /just a moment|challenge-platform|cf-chl|attention required/i.test(body.slice(0, 8000)));
    return { ok: r.ok && !blocked, status: r.status, blocked, body, type: r.headers.get('content-type') || '' };
  } catch (e) {
    return { ok: false, status: 0, blocked: false, body: '', type: '', error: e.cause?.code || e.name || String(e) };
  }
}
async function getJSON(url) {
  const r = await get(url, 'application/json');
  if (!r.ok) return r;
  try { return { ...r, json: JSON.parse(r.body) }; } catch { return { ...r, ok: false, error: 'invalid-json' }; }
}

/* ---------- form (POST + CSRF Laravel) ---------- */
async function postForm(base, form) {
  const key = `POST ${base}${form.page} ${new URLSearchParams(Object.entries(form.fields).sort()).toString()}`;
  const c = CACHE?.[key];
  if (c) return { ok: c.status >= 200 && c.status < 300, status: c.status, body: c.body || '', type: c.type || '' };
  const hdr = { 'User-Agent': UA, 'Accept-Language': 'id,en;q=0.8', ...EXTRA_HEADERS };
  try {
    const g = await fetch(base + form.page, { headers: { ...hdr, Accept: 'text/html' }, signal: AbortSignal.timeout(TIMEOUT) });
    const html = await g.text();
    if (g.headers.get('cf-mitigated') === 'challenge' || !g.ok) { if (CACHE_DIR) MISSES.add(key); return { ok: false, status: g.status, blocked: g.status === 403 }; }
    const token = (html.match(/name=["']_token["'][^>]*value=["']([^"']+)/i) || html.match(/name=["']csrf-token["'][^>]*content=["']([^"']+)/i) || [])[1];
    const cookie = (g.headers.getSetCookie?.() || []).map(x => x.split(';')[0]).join('; ');
    const fields = {};
    for (const [k, v] of Object.entries(form.fields)) {
      const m = /^\$first:(.+)$/.exec(v);
      fields[k] = m ? (html.match(new RegExp(`<select[^>]*name=["']${m[1]}["'][\\s\\S]*?<option[^>]*value=["']([^"']+)`, 'i')) || [])[1] || '' : v;
    }
    const r = await fetch(base + form.page, {
      method: 'POST', signal: AbortSignal.timeout(TIMEOUT),
      headers: { ...hdr, Accept: 'text/html', 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Referer: base + form.page },
      body: new URLSearchParams({ _token: token || '', ...fields }),
    });
    return { ok: r.ok, status: r.status, body: await r.text(), type: r.headers.get('content-type') || '' };
  } catch (e) { return { ok: false, status: 0, error: e.cause?.code || e.name }; }
}

/* ---------- robots.txt ---------- */
async function robotsFor(base) {
  const r = await get(`${base}/robots.txt`, 'text/plain');
  if (!r.ok || !/text\/plain/i.test(r.type)) return () => true;
  const rules = [];
  let applies = false, prevWasUA = false;
  for (const raw of r.body.split(/\r?\n/)) {
    const m = raw.replace(/#.*/, '').trim().match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') {
      if (!prevWasUA) applies = false;
      if (val === '*' || /fti-assist/i.test(val)) applies = true;
      prevWasUA = true;
    } else {
      prevWasUA = false;
      if (applies && (key === 'allow' || key === 'disallow') && val) rules.push({ allow: key === 'allow', p: val.replace(/\*.*$/, '') });
    }
  }
  return p => {
    let best = null;
    for (const rule of rules) if (p.startsWith(rule.p) && (!best || rule.p.length > best.p.length)) best = rule;
    return !best || best.allow;
  };
}

/* ---------- penemuan subdomain ---------- */
const inDomain = h => h === DOMAIN || h.endsWith(`.${DOMAIN}`);
function discover(text, found) {
  for (const m of String(text).matchAll(/(https?):\/\/([a-z0-9.-]+)(:\d+)?/gi)) {
    const host = m[2].toLowerCase().replace(/\.$/, '');
    if (!inDomain(host) || SKIP_HOST.test(host)) continue;
    const key = host + (m[3] || '');
    // Tautan http:// dinaikkan ke https:// (kecuali host lokal untuk pengujian).
    const proto = /^(localhost|127\.)/.test(host) ? m[1].toLowerCase() : 'https';
    if (!found.has(key)) found.set(key, `${proto}://${key}`);
  }
}
async function crtsh(found) {
  const r = await getJSON(`https://crt.sh/?q=%25.${encodeURIComponent(DOMAIN)}&output=json`);
  if (!r.ok || !Array.isArray(r.json)) { console.log(`  crt.sh tidak tersedia (${r.status || r.error}), dilewati`); return; }
  const before = found.size;
  for (const e of r.json) for (const n of String(e.name_value || '').split('\n')) {
    const host = n.trim().toLowerCase();
    if (!host || host.includes('*') || !inDomain(host) || SKIP_HOST.test(host)) continue;
    if (!found.has(host)) found.set(host, `https://${host}`);
  }
  console.log(`  crt.sh: +${found.size - before} subdomain`);
}

/* ---------- scraping per host ---------- */
function wpItem(p, type, host, flags, textLimit) {
  const title = toText(p.title?.rendered || '');
  const text = toText(p.content?.rendered || '');
  return {
    id: sha(p.link).slice(0, 12), host, url: p.link, type,
    title: title || '(tanpa judul)',
    date: p.date ? p.date.slice(0, 10) : null,
    modified: p.modified ? p.modified.slice(0, 10) : null,
    excerpt: clip(toText(p.excerpt?.rendered || '') || text, 280),
    text: clip(text, textLimit),
    fti: flags.fti || FTI_RE.test(`${title} ${text.slice(0, 3000)}`),
  };
}
function tablesOf(html) {
  const rows = [];
  for (const tr of html.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)) {
    const cells = [...tr[0].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(c => toText(c[1]).replace(/\s+/g, ' '));
    if (cells.some(Boolean)) rows.push(cells);
  }
  return rows.slice(0, 400);
}
function htmlItem(url, host, html, isPriority, textLimit, type = 'site') {
  const title = toText((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '') || host;
  const desc = decode((html.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)/i) || [])[1] || '');
  const main = (html.match(/<main\b[\s\S]*<\/main>/i) || html.match(/<body[\s\S]*<\/body>/i) || [html])[0];
  const text = toText(main);
  const table = tablesOf(main);
  const h2 = toText((main.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i) || [])[1] || '');
  return {
    ...(table.length ? { table } : {}),
    _h2: h2,
    id: sha(url).slice(0, 12), host, url, type,
    title, date: null, modified: null,
    excerpt: clip(desc || text, 280), text: clip(text, textLimit),
    fti: isPriority || FTI_RE.test(`${title} ${desc}`),
  };
}

const SKIP_PATH = /\/(login|logout|register|signup|daftar-akun|password|admin|wp-admin|cart|checkout)\b|\/download\b|\.(pdf|jpe?g|png|gif|webp|svg|zip|rar|docx?|xlsx?|pptx?|mp4)$/i;
function sameHostLinks(html, base) {
  const out = new Set();
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["']/gi)) {
    let u; try { u = new URL(decode(m[1]), `${base}/`); } catch { continue; }
    if (u.origin !== base || u.search || SKIP_PATH.test(u.pathname)) continue;
    const clean = u.origin + u.pathname.replace(/\/+$/, '');
    if (clean !== base) out.add(clean);
  }
  return [...out];
}

async function scrapeHost(base, found) {
  const host = new URL(base).host;
  const isPriority = base === PRIORITY;
  const isSeed = SEEDS.includes(base);
  const L = isPriority ? LIMITS.priority : isSeed ? LIMITS.other : LIMITS.sub;
  const src = { host, origin: base, ok: false, kind: null, status: null, items: 0 };
  const items = [];
  const allowed = await robotsFor(base);

  // 1) WordPress REST API
  if (allowed('/wp-json/wp/v2/posts')) {
    const posts = await getJSON(`${base}/wp-json/wp/v2/posts?per_page=${L.posts}&_fields=${WP_FIELDS}`);
    src.status = posts.status;
    if (posts.blocked && !CACHE_DIR) { src.blocked = true; src.error = 'cloudflare-challenge'; return { src, items }; }
    // Mode cache: tetap minta URL lain agar semua yang diblokir tercatat di misses.json sekaligus.
    if ((posts.ok && Array.isArray(posts.json)) || (posts.blocked && CACHE_DIR)) {
      src.kind = 'wordpress';
      if (posts.blocked) src.blocked = true;
      discover(posts.body, found);
      for (const p of (Array.isArray(posts.json) ? posts.json : [])) if (p.link) items.push(wpItem(p, 'post', host, { fti: isPriority }, L.text));
      const pages = await getJSON(`${base}/wp-json/wp/v2/pages?per_page=${L.pages}&orderby=modified&order=desc&_fields=${WP_FIELDS}`);
      if (pages.ok && Array.isArray(pages.json)) for (const p of pages.json) if (p.link) items.push(wpItem(p, 'page', host, { fti: isPriority }, L.text));
      if (isSeed && !isPriority && TOPIC_QUERIES.length) {
        const ids = { post: new Set(), page: new Set() };
        for (const q of TOPIC_QUERIES) {
          const r = await getJSON(`${base}/wp-json/wp/v2/search?search=${encodeURIComponent(q)}&per_page=5&_fields=id,subtype`);
          if (r.ok && Array.isArray(r.json)) for (const h of r.json) ids[h.subtype]?.add(h.id);
        }
        for (const [sub, set] of Object.entries(ids)) {
          if (!set.size) continue;
          const r = await getJSON(`${base}/wp-json/wp/v2/${sub}s?include=${[...set].sort((a, b) => a - b).join(',')}&per_page=100&_fields=${WP_FIELDS}`);
          if (r.ok && Array.isArray(r.json)) for (const p of r.json) if (p.link) items.push(wpItem(p, sub, host, { fti: false }, L.text));
        }
      }
      if (FOCUS_CATEGORY && isSeed && !isPriority) {
        const cat = await getJSON(`${base}/wp-json/wp/v2/categories?slug=${encodeURIComponent(FOCUS_CATEGORY)}&_fields=id`);
        const catId = cat.ok && Array.isArray(cat.json) && cat.json[0]?.id;
        if (catId) {
          const fp = await getJSON(`${base}/wp-json/wp/v2/posts?categories=${catId}&per_page=50&_fields=${WP_FIELDS}`);
          if (fp.ok && Array.isArray(fp.json)) for (const p of fp.json) if (p.link) items.push(wpItem(p, 'post', host, { fti: true }, LIMITS.priority.text));
        }
      }
    }
  }

  // 2) Halaman depan: ringkasan (non-WP) + penemuan subdomain
  if (allowed('/')) {
    const home = await get(`${base}/`);
    src.status ??= home.status;
    if (home.blocked && !items.length) { src.blocked = true; src.error = 'cloudflare-challenge'; src.status = home.status; return { src, items }; }
    if (home.ok && /html/i.test(home.type)) {
      discover(home.body, found);
      if (src.kind !== 'wordpress') {
        src.kind = 'html'; src.status = home.status;
        items.push(htmlItem(`${base}/`, host, home.body, isPriority, L.text));
        // Crawl dangkal: halaman menu di host yang sama (biaya, jadwal, FAQ, dst.)
        for (const url of sameHostLinks(home.body, base).slice(0, L.subpages)) {
          if (!allowed(new URL(url).pathname)) continue;
          const r = await get(url);
          if (r.ok && /html/i.test(r.type)) items.push(htmlItem(url, host, r.body, isPriority, L.text, 'page'));
        }
      }
      for (const form of isSeed ? FORM_SOURCES[host] || [] : []) {
        const r = await postForm(base, form);
        if (!r.ok) continue;
        const it = htmlItem(`${base}${form.page}#${encodeURIComponent(Object.values(form.fields)[0])}`, host, r.body, false, L.text, 'page');
        const at = form.startAfter ? it.text.lastIndexOf(form.startAfter) : -1;
        if (at >= 0) it.text = it.text.slice(at + form.startAfter.length).trim();
        it.title = form.title; it.topic = form.topic; it.fti = !!form.fti;
        it.excerpt = clip(it.text, 280);
        items.push(it);
      }
    } else if (!items.length) {
      src.status = home.status; src.error = home.error || `http-${home.status}`;
    }
  } else if (!items.length) {
    src.error = 'robots-disallow';
  }

  // Judul generik yang dipakai beberapa halaman (mis. "Detail Berita") → pakai subjudul <h2>.
  const titleCount = items.reduce((m, i) => m.set(i.title, (m.get(i.title) || 0) + 1), new Map());
  for (const i of items) {
    if (titleCount.get(i.title) > 1 && i._h2) i.title = i._h2;
    if (i.type === 'site') i.title = `${i.title} — ${host}`;
    delete i._h2;
  }
  src.ok = items.length > 0;
  if (src.ok) { delete src.blocked; delete src.error; }
  else if (src.blocked) src.error = 'cloudflare-challenge';
  src.items = items.length;
  return { src, items };
}

async function pool(origins, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, origins.length) }, async () => {
    while (i < origins.length) await fn(origins[i++]);
  }));
}

/* ---------- main ---------- */
async function main() {
  const now = new Date().toISOString();
  let prev = null;
  try { prev = JSON.parse(await readFile(OUT_JSON, 'utf8')); } catch { /* belum ada */ }
  if (CACHE_DIR) {
    try { CACHE = JSON.parse(await readFile(path.join(CACHE_DIR, 'cache.json'), 'utf8')); } catch { CACHE = {}; }
    console.log(`Cache: ${Object.keys(CACHE).length} URL dari ${CACHE_DIR}`);
  }

  const found = new Map(SEEDS.map(o => [new URL(o).host, o]));
  const done = new Set();
  const results = [];
  const run = o => pool(o, async origin => {
    done.add(origin);
    const r = await scrapeHost(origin, found);
    results.push(r);
    const s = r.src;
    console.log(`  ${s.ok ? '✓' : s.blocked ? '⛔' : '✗'} ${s.host.padEnd(32)} ${s.kind || '-'} · ${s.items} item${s.ok ? '' : ` · ${s.error || s.status}`}`);
  });

  console.log(`FTI Assistant — sinkronisasi ${now}`);
  console.log('Sumber:');
  await run(SEEDS);
  if (USE_CRTSH) await crtsh(found);
  for (;DISCOVER;) {
    const pending = [...found.values()].filter(o => !done.has(o)).slice(0, MAX_HOSTS - done.size);
    if (!pending.length) break;
    console.log(`Subdomain (${pending.length}):`);
    await run(pending);
  }

  // Gabungkan dengan data lama: host yang gagal mempertahankan item lamanya.
  const prevItems = prev?.items || [];
  const prevSrc = new Map((prev?.sources || []).map(s => [s.host, s]));
  const sources = [];
  let items = [];
  for (const { src, items: got } of results) {
    const old = prevSrc.get(src.host);
    if (src.ok) {
      src.last_ok = now;
      items.push(...got);
    } else {
      src.last_ok = old?.last_ok || null;
      const kept = prevItems.filter(i => i.host === src.host);
      if (kept.length) { src.stale = true; src.items = kept.length; items.push(...kept); }
    }
    sources.push(src);
  }
  for (const [host, old] of prevSrc) {           // host lama yang tidak diproses kali ini
    if (sources.some(s => s.host === host)) continue;
    if (!DISCOVER) continue;                      // sumber di luar daftar dibuang
    const kept = prevItems.filter(i => i.host === host);
    if (kept.length) { sources.push({ ...old, stale: true, note: 'tidak dicek pada sinkronisasi ini' }); items.push(...kept); }
  }

  const seen = new Set();
  items = items.filter(i => !seen.has(i.url) && seen.add(i.url))
    .sort((a, b) => (b.fti - a.fti) || String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, MAX_ITEMS)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  sources.sort((a, b) => (SEEDS.indexOf(a.origin) + 1 || 999) - (SEEDS.indexOf(b.origin) + 1 || 999) || a.host.localeCompare(b.host));

  const contentHash = sha(JSON.stringify(items));
  const statusHash = sha(JSON.stringify(sources.map(s => [s.host, s.ok, !!s.blocked, !!s.stale, s.items])));
  if (prev && prev.content_hash === contentHash && prev.status_hash === statusHash) {
    console.log('\nTidak ada perubahan — file data tidak ditulis ulang.');
  } else {
    const out = {
      version: 1,
      domain: DOMAIN,
      priority_host: new URL(PRIORITY).host,
      updated_at: prev?.content_hash === contentHash ? prev.updated_at : now,
      checked_at: now,
      content_hash: contentHash,
      status_hash: statusHash,
      sources,
      items,
    };
    const json = JSON.stringify(out);
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(OUT_JSON, json + '\n');
    await writeFile(OUT_JS, `/* Dibuat otomatis oleh scripts/update-kb.mjs — jangan diedit manual. */\nwindow.FTI_KB=${json};\n`);
    console.log(`\nDitulis: ${path.relative(ROOT, OUT_JSON)} (${items.length} item, ${(json.length / 1024).toFixed(0)} KB)`);
  }

  if (CACHE_DIR) {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(path.join(CACHE_DIR, 'misses.json'), JSON.stringify([...MISSES], null, 1));
    console.log(`Cache: ${MISSES.size} URL diblokir belum ada di cache → ${path.join(CACHE_DIR, 'misses.json')}`);
  }
  const ok = sources.filter(s => s.ok).length;
  const blocked = sources.filter(s => s.blocked).length;
  console.log(`Ringkasan: ${ok} host berhasil, ${blocked} diblokir (Cloudflare), ${sources.length - ok - blocked} gagal lainnya.`);
  const pri = sources.find(s => s.origin === PRIORITY);
  if (!pri?.ok) {
    console.error(`\n⚠️  Host prioritas ${new URL(PRIORITY).host} gagal (${pri?.error || pri?.status}).` +
      (pri?.blocked ? ' Situs memakai Cloudflare challenge — minta admin UNMER membuat aturan whitelist (lihat README).' : ''));
    process.exitCode = 1;
  }
}

main().catch(e => { console.error(e); process.exit(2); });
