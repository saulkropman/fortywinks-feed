// Daily Forty Winks AU feed refresh.
// Fetches every product in the sitemap, builds one row per variant SKU, compares with the
// last saved feed and writes (in data/):
//   fortywinks-au-products.csv   full feed, one row per variant SKU
//   latest-changed-rows.csv      full rows for SKUs that are new or changed this run
//   latest-changes.csv           field-level changes this run (old -> new)
//   change-log.csv               every change ever, appended
//   run-report.json              counts, failures, timing
import fs from 'node:fs';
import path from 'node:path';
import { parseProduct, COLUMNS, PRODUCT_COLUMNS, BASE } from './parse.mjs';

const DATA = path.resolve(process.env.DATA_DIR || 'data');
const ONLY_URLS = (process.env.ONLY_URLS || '').split(',').map(u => u.trim()).filter(Boolean);
const LIMIT = ONLY_URLS.length || Number(process.env.LIMIT || 0);

// Forty Winks blocks plain requests (HTTP 403), so pages go through a scraping service.
// Litescrape is the main service; the others are backups (first one with a key wins).
const LITESCRAPE_KEY = process.env.LITESCRAPE_API_KEY || '';
const LITESCRAPE_BASE = (process.env.LITESCRAPE_API_URL || 'https://api.litescrape.com').replace(/\/$/, '');
const ZYTE_KEY = process.env.ZYTE_API_KEY || '';
const ZENROWS_KEY = process.env.ZENROWS_API_KEY || '';
const BRIGHTDATA_KEY = process.env.BRIGHTDATA_API_KEY || '', BRIGHTDATA_ZONE = process.env.BRIGHTDATA_ZONE || 'web_unlocker1';
const KEYS = { litescrape: LITESCRAPE_KEY, zyte: ZYTE_KEY, zenrows: ZENROWS_KEY, brightdata: BRIGHTDATA_KEY };
const ORDER = (process.env.SERVICE_ORDER || 'zyte,litescrape,zenrows,brightdata').split(',').map(s => s.trim()).filter(s => KEYS[s]);
const WANT = (process.env.PROVIDER || 'auto').toLowerCase();
let PROVIDER = ORDER.includes(WANT) ? WANT : ORDER[0] || 'direct';
const nextService = cur => ORDER[ORDER.indexOf(cur) + 1] || ORDER.find(n => n !== cur) || '';
const CONCURRENCY = Number(process.env.CONCURRENCY || (PROVIDER === 'direct' ? 1 : 2));
const DELAY_MS = Number(process.env.DELAY_MS || (PROVIDER === 'direct' ? 6000 : 2500));
const MIN_OK_SHARE = 0.8; // below this, keep the old feed and fail the run

const FEED = path.join(DATA, 'fortywinks-au-products.csv');
const GROUPED = path.join(DATA, 'fortywinks-au-grouped.csv');
const now = new Date().toISOString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LOG = [];
const log = (...a) => { const line = [new Date().toISOString().slice(11, 19), ...a].join(' '); LOG.push(line); if (LOG.length > 80) LOG.shift(); console.log(line); };

// ---------- CSV ----------
const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
const toCSV = (cols, rows) => '﻿' + [cols.map(q).join(','), ...rows.map(r => cols.map(c => q(r[c])).join(','))].join('\r\n') + '\r\n';
export function parseCSV(text) {
  text = text.replace(/^﻿/, '');
  const out = []; let row = [], f = '', inq = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inq) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else inq = false; } else f += c; }
    else if (c === '"') inq = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); out.push(row); row = []; f = ''; }
    else if (c !== '\r') f += c;
  }
  if (f || row.length) { row.push(f); out.push(row); }
  const [head, ...body] = out;
  return body.filter(r => r.length > 1).map(r => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

// ---------- fetching ----------
const CALLS = { litescrape: 0, zyte: 0, zyte_browser: 0, zenrows: 0, brightdata: 0, direct: 0 };
const looksBlocked = html => !html.includes('self.__next_f') && !html.includes('<urlset');

async function fetchOnce(url, kind) {
  const t0 = Date.now(), signal = AbortSignal.timeout(150000);
  let res, text, status;
  CALLS[PROVIDER]++;
  if (PROVIDER === 'litescrape') {
    // Plain (curl) requests get a 403, so a real browser is needed. Pages only need their scripts.
    const body = { url, respond_with: 'html', engine: 'browser', assert_status_code: 200, timeout: 120 };
    if (kind === 'page') body.target_selector = 'script';
    res = await fetch(LITESCRAPE_BASE + '/api/web/fetch', { method: 'POST', signal,
      headers: { authorization: 'Bearer ' + LITESCRAPE_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body) });
    const raw = await res.text(); status = res.status;
    if (!res.ok && /\b404\b/.test(raw)) return { status: 404, text: '' };
    try { const j = JSON.parse(raw); text = j.html ?? j.text ?? j.content ?? ''; } catch { text = raw; }
  } else if (PROVIDER === 'zyte') {
    // Cheap raw request first; if Forty Winks blocks it, use Zyte's browser.
    const call = async extra => {
      const r = await fetch('https://api.zyte.com/v1/extract', { method: 'POST', signal,
        headers: { authorization: 'Basic ' + Buffer.from(ZYTE_KEY + ':').toString('base64'), 'content-type': 'application/json' },
        body: JSON.stringify({ url, geolocation: 'AU', ...extra }) });
      const raw = await r.text();
      if (!r.ok) return { res: r, status: r.status, text: raw };
      const j = JSON.parse(raw);
      const t = j.browserHtml ?? (j.httpResponseBody ? Buffer.from(j.httpResponseBody, 'base64').toString('utf8') : '');
      return { res: r, status: j.statusCode || 200, text: t };
    };
    ({ res, status, text } = await call({ httpResponseBody: true }));
    if (status === 403 || (status === 200 && looksBlocked(text))) { CALLS.zyte_browser++; ({ res, status, text } = await call({ browserHtml: true })); }
  } else if (PROVIDER === 'zenrows') {
    const qs = new URLSearchParams({ apikey: ZENROWS_KEY, url, premium_proxy: 'true', proxy_country: 'au', js_render: 'true', original_status: 'true' });
    res = await fetch('https://api.zenrows.com/v1/?' + qs, { signal }); text = await res.text(); status = res.status;
  } else if (PROVIDER === 'brightdata') {
    res = await fetch('https://api.brightdata.com/request', { method: 'POST', signal,
      headers: { authorization: 'Bearer ' + BRIGHTDATA_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ zone: BRIGHTDATA_ZONE, url, format: 'raw', country: 'au' }) });
    text = await res.text(); status = res.status;
  } else {
    res = await fetch(url, { signal, headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', 'accept-language': 'en-AU,en;q=0.9' } });
    text = await res.text(); status = res.status;
  }
  log(`${PROVIDER} ${status} ${((Date.now() - t0) / 1000).toFixed(1)}s ${text.length}B ${url}`);
  if (status === 404) return { status: 404, text: '' };
  if (!res.ok || status >= 400) throw new Error(`${PROVIDER} HTTP ${status} for ${url}: ${String(text).slice(0, 300).replace(/\s+/g, ' ')}`);
  if (looksBlocked(text)) throw new Error(`${PROVIDER} returned a page without product data (${text.length}B)`);
  return { status: 200, text };
}

// Forty Winks blocks about 1 in 3 first tries at random (tested Dec 2026), so pages get 4 tries.
async function get(url, kind = 'page', tries = Number(process.env.TRIES || 4)) {
  let last;
  for (let t = 1; t <= tries; t++) {
    try { return await fetchOnce(url, kind); }
    catch (e) { last = e; log(`try ${t} ${url}: ${e.message.slice(0, 160)}`); if (t < tries) await sleep(Number(process.env.RETRY_WAIT_MS ?? 8000) * t); }
  }
  throw last;
}

// ---------- product list ----------
// data/product-urls.txt (known products) plus anything new in the sitemap.
const URLS_FILE = path.join(DATA, 'product-urls.txt');
const norm = u => u.split(/[?#]/)[0].replace(/\/?$/, '/');
async function productUrls(prevRows) {
  const known = new Set(fs.existsSync(URLS_FILE) ? fs.readFileSync(URLS_FILE, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(norm) : []);
  for (const r of prevRows) if (r.product_url) known.add(norm(r.product_url));
  const listed = new Set(), sources = {};
  try {
    const { text } = await get(BASE + '/sitemap-products.xml', 'sitemap');
    for (const m of text.matchAll(/https:\/\/www\.fortywinks\.com\.au\/products\/[^\s<>"'&]+/g)) listed.add(norm(m[0]));
    sources.sitemap = `ok (${listed.size})`;
  } catch (e) { sources.sitemap = 'failed: ' + e.message; log('sitemap failed: ' + e.message); }
  const added = [...listed].filter(u => !known.has(u));
  const urls = [...new Set([...known, ...listed])].sort();
  if (urls.length < Number(process.env.MIN_PRODUCTS || 100)) throw new Error(`Product list looks wrong: only ${urls.length} product URLs (${JSON.stringify(sources)})`);
  return { urls, added, sources, listed, sitemapOk: listed.size > 0 };
}

// ---------- grouping ----------
const uniq = a => [...new Set(a.filter(Boolean))];
const uniqBy = (a, k) => [...new Map(a.map(x => [k(x), x])).values()];
function groupRows(rows) {
  const by = new Map();
  for (const r of rows) { if (!by.has(r.product_id)) by.set(r.product_id, []); by.get(r.product_id).push(r); }
  return [...by.values()].map(vs => {
    const d = vs.find(v => v.is_default_variant === 'true') || vs[0];
    const prices = vs.map(v => Number(v.price)).filter(n => n > 0);
    return {
      ...Object.fromEntries(PRODUCT_COLUMNS.map(c => [c, d[c]])),
      default_sku: d.sku,
      variant_count: vs.length,
      skus: vs.map(v => v.sku).join(' | '),
      sizes: uniq(vs.map(v => v.size)).join(' | '),
      feels: uniq(vs.map(v => v.feel)).join(' | '),
      colours: uniq(vs.map(v => v.colour)).join(' | '),
      other_options: uniq(vs.map(v => v.other_options)).join(' || '),
      price_from: prices.length ? Math.min(...prices) : '',
      price_to: prices.length ? Math.max(...prices) : '',
      goes_with: JSON.stringify(uniqBy(vs.flatMap(v => { try { return JSON.parse(v.goes_with || '[]'); } catch { return []; } }), x => x.sku)),
      any_available: vs.some(v => v.available === 'true') ? 'true' : 'false',
      variants: JSON.stringify(vs.map(v => ({ sku: v.sku, size: v.size, feel: v.feel, colour: v.colour, options: v.other_options, dimensions: v.dimensions, price: v.price, available: v.available, url: v.variant_url }))),
      image_urls: uniq(vs.flatMap(v => { try { return JSON.parse(v.image_urls); } catch { return []; } })).length ? JSON.stringify(uniq(vs.flatMap(v => { try { return JSON.parse(v.image_urls); } catch { return []; } }))) : '[]',
      last_changed_utc: vs.map(v => v.last_changed_utc).sort().pop(),
      last_checked_utc: vs.map(v => v.last_checked_utc).sort().pop(),
    };
  }).sort((a, b) => a.product_id.localeCompare(b.product_id));
}
const GROUPED_COLUMNS = [...PRODUCT_COLUMNS, 'default_sku', 'variant_count', 'skus', 'sizes', 'feels', 'colours', 'other_options',
  'price_from', 'price_to', 'goes_with', 'any_available', 'variants', 'image_urls', 'last_changed_utc', 'last_checked_utc'];

// ---------- diff ----------
const PRICE = ['price', 'on_sale'];
const STOCK = ['available', 'web_sellable', 'quick_ship'];
const IGNORE = new Set(['last_changed_utc', 'last_checked_utc', 'goes_with', 'feel_description']);
const typeOf = f => PRICE.includes(f) ? 'price' : STOCK.includes(f) ? 'stock' : 'content';
// Text that comes back blank keeps its last good value (guards against a half-loaded page).
const KEEP_IF_BLANK = ['brand', 'category', 'subcategory', 'summary', 'description', 'features', 'feature_details', 'dimensions',
  'weight', 'warranty_years', 'care_instructions', 'delivery_returns', 'main_image_url'];
const KEEP_IF_EMPTY_JSON = ['faqs', 'image_urls'];

export async function main() {
  fs.mkdirSync(DATA, { recursive: true });
  const skipHours = Number(process.env.SKIP_IF_RECENT_HOURS || 0);
  if (skipHours > 0) {
    try {
      const last = JSON.parse(fs.readFileSync(path.join(DATA, 'run-report.json'), 'utf8'));
      const ageH = (Date.now() - Date.parse(last.run_utc)) / 3600000;
      if (last.result === 'ok' && ageH < skipHours) { log(`last good run ${ageH.toFixed(1)}h ago: skipping`); return; }
    } catch {}
  }
  log(`services in order: ${ORDER.join(', ') || 'none (direct)'}; starting with ${PROVIDER}`);
  // Health check: if the main service can't fetch a page, move to the next one.
  const probe = BASE + '/products/tempur-symphony-pillow/';
  if (PROVIDER !== 'direct') {
    for (let i = ORDER.indexOf(PROVIDER); ; i++) {
      if (i >= ORDER.length) throw new Error('no scraping service could fetch a page');
      PROVIDER = ORDER[i];
      let ok = false;
      for (let t = 1; t <= 3 && !ok; t++) { // the site blocks some tries at random, so allow 3
        try { await fetchOnce(probe, 'page'); ok = true; log(`${PROVIDER} health check ok (try ${t})`); }
        catch (e) { log(`${PROVIDER} health check try ${t} failed: ${e.message.slice(0, 160)}`); if (t < 3) await sleep(5000); }
      }
      if (ok) break;
    }
  }

  const prevRows = fs.existsSync(FEED) ? parseCSV(fs.readFileSync(FEED, 'utf8')) : [];
  const prev = new Map(prevRows.map(r => [r.sku, r]));
  const prevByProduct = new Map();
  for (const r of prevRows) { const u = norm(r.product_url); if (!prevByProduct.has(u)) prevByProduct.set(u, []); prevByProduct.get(u).push(r); }
  log(`previous feed: ${prevRows.length} SKUs`);

  const MAIN = PROVIDER;
  const { urls: allUrls, added, sources, listed, sitemapOk } = await productUrls(prevRows);
  const MISSING_FILE = path.join(DATA, 'missing.json');
  const missingBefore = fs.existsSync(MISSING_FILE) ? JSON.parse(fs.readFileSync(MISSING_FILE, 'utf8')) : {};
  const missingNow = {}, notFoundKept = [];
  let urls = ONLY_URLS.length ? ONLY_URLS.map(norm) : LIMIT ? [...added, ...allUrls.filter(u => !added.includes(u))].slice(0, LIMIT) : allUrls;
  log(`products: ${urls.length} to fetch (${added.length} new in sitemap) ${JSON.stringify(sources)}`);

  const fresh = [], failed = [], gone = [];
  let cursor = 0, done = 0;
  const worker = async () => {
    while (cursor < urls.length) {
      const url = urls[cursor++];
      try {
        const { status, text } = await get(url);
        if (status === 404) {
          // Only drop a product after 2 runs of 404s in a row, and never while the sitemap still lists it.
          missingNow[url] = (missingBefore[url] || 0) + 1;
          if (missingNow[url] >= 2 && !listed.has(url)) { gone.push(url); log(`GONE ${url}`); }
          else { notFoundKept.push(url); log(`404 but keeping for now (${missingNow[url]} run(s)) ${url}`); }
        } else {
          const { rows, ok, reason } = parseProduct(text, url);
          if (!ok) throw new Error(reason);
          fresh.push(...rows.map(r => ({ ...r, last_checked_utc: now })));
        }
      } catch (e) {
        failed.push({ url, error: String(e.message || e) });
        log(`FAIL ${url}: ${e.message || e}`);
      }
      if (++done % 25 === 0) log(`${done}/${urls.length} done, ${fresh.length} SKUs`);
      await sleep(DELAY_MS * (1 + Math.random() * 0.3));
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  // Second pass: failed pages get one more go, through the next service if there is one.
  if (failed.length && failed.length <= urls.length * 0.2) {
    const retry = failed.splice(0).map(f => f.url);
    const nx = nextService(PROVIDER); if (nx) PROVIDER = nx;
    log(`second pass for ${retry.length} failed pages using ${PROVIDER}`);
    await sleep(Number(process.env.SECOND_PASS_WAIT_MS ?? 30000));
    urls.push(...retry);
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, retry.length) }, worker));
    urls.splice(urls.length - retry.length);
  }
  if (!LIMIT) {
    fs.writeFileSync(URLS_FILE, allUrls.filter(u => !gone.includes(u)).join('\n') + '\n');
    for (const u of gone) delete missingNow[u];
    fs.writeFileSync(MISSING_FILE, JSON.stringify(missingNow, null, 2) + '\n');
  }

  const okProducts = urls.length - failed.length - gone.length - notFoundKept.length;
  const report = { run_utc: now, service: MAIN, second_pass_service: PROVIDER !== MAIN ? PROVIDER : '', calls: CALLS, product_sources: sources,
    products_new_in_sitemap: added, products_gone: gone, products_404_kept: notFoundKept, products_checked: urls.length, products_ok: okProducts, products_failed: failed.length, failed };
  if (!LIMIT && okProducts < (urls.length - gone.length - notFoundKept.length) * MIN_OK_SHARE) {
    report.result = 'aborted: too many failures, previous feed kept'; report.log = LOG;
    fs.writeFileSync(path.join(DATA, 'run-report.json'), JSON.stringify(report, null, 2));
    console.error(report.result); process.exit(1);
  }

  // Products that failed this run keep their previous rows.
  const keepUrls = new Set([...failed.map(f => f.url), ...notFoundKept]);
  const carried = [...keepUrls].flatMap(u => prevByProduct.get(u) || []);
  const live = new Set(urls);
  let keptBlank = 0;
  for (const r of fresh) {
    const p = prev.get(r.sku); if (!p) continue;
    for (const f of KEEP_IF_BLANK) if (!String(r[f] ?? '').trim() && String(p[f] ?? '').trim()) { r[f] = p[f]; keptBlank++; }
    for (const f of KEEP_IF_EMPTY_JSON) if ((r[f] === '[]' || !r[f]) && p[f] && p[f] !== '[]') { r[f] = p[f]; keptBlank++; }
  }
  log(`steadying: kept ${keptBlank} blank details`);
  // One SKU can appear on two product pages (bundles). Keep the first.
  const seen = new Set();
  const next = [...fresh, ...carried].filter(r => !seen.has(r.sku) && seen.add(r.sku));

  const changes = [], changedSkus = new Set();
  const prevCols = new Set(Object.keys(prevRows[0] || {}));
  for (const r of next) {
    const p = prev.get(r.sku);
    if (!p) { if (prevRows.length) { changes.push({ change_type: 'new_sku', sku: r.sku, product_id: r.product_id, field: '', old_value: '', new_value: r.variant_name }); changedSkus.add(r.sku); } r.last_changed_utc ||= now; continue; }
    let diff = false;
    for (const f of COLUMNS) {
      if (IGNORE.has(f) || !prevCols.has(f) || String(p[f] ?? '') === String(r[f] ?? '')) continue;
      changes.push({ change_type: typeOf(f), sku: r.sku, product_id: r.product_id, field: f, old_value: String(p[f] ?? ''), new_value: String(r[f] ?? '') });
      diff = true;
    }
    r.last_changed_utc = diff ? now : (p.last_changed_utc || now);
    if (diff) changedSkus.add(r.sku);
  }
  const nextSkus = new Set(next.map(r => r.sku));
  for (const p of prevRows) {
    if (nextSkus.has(p.sku)) continue;
    if (LIMIT && !live.has(norm(p.product_url))) { next.push(p); continue; } // partial test run: keep unseen products
    changes.push({ change_type: 'removed_sku', sku: p.sku, product_id: p.product_id, field: '', old_value: p.variant_name, new_value: '' });
  }
  for (const c of changes) c.run_utc = now;

  // Feel description: some brands (e.g. Sealy) don't tag a comfort level, so use the site's own
  // wording for the same feel from other products.
  const feelText = new Map();
  for (const r of next) if (r.feel && r.feel_description) feelText.set(r.feel.toLowerCase(), r.feel_description);
  const FEEL_ALIAS = { 'super firm': 'extra firm', 'extra firm': 'super firm', 'ultra plush': 'plush', 'medium firm': 'firm' };
  for (const r of next) if (r.feel && !r.feel_description) {
    const f = r.feel.toLowerCase();
    r.feel_description = feelText.get(f) || feelText.get(FEEL_ALIAS[f]) || '';
  }

  // "Goes with": turn the SKUs each page links to into names and links, using the feed itself.
  const bySku = new Map(next.map(r => [r.sku, r]));
  for (const r of next) {
    const items = String(r.goes_with_skus || '').split(' | ').filter(Boolean).map(s => bySku.get(s)).filter(Boolean);
    r.goes_with = items.length ? JSON.stringify(items.map(i => ({ sku: i.sku, name: i.variant_name, url: i.variant_url }))) : '';
  }
  next.sort((a, b) => a.product_id.localeCompare(b.product_id) || a.sku.localeCompare(b.sku));
  const changeCols = ['run_utc', 'change_type', 'sku', 'product_id', 'field', 'old_value', 'new_value'];
  fs.writeFileSync(FEED, toCSV(COLUMNS, next));
  // One feed only (no grouped file). Set GROUPED_FEED=1 to also write the grouped file.
  if (process.env.GROUPED_FEED === '1') fs.writeFileSync(GROUPED, toCSV(GROUPED_COLUMNS, groupRows(next)));
  fs.writeFileSync(path.join(DATA, 'latest-changed-rows.csv'), toCSV(COLUMNS, next.filter(r => changedSkus.has(r.sku))));
  fs.writeFileSync(path.join(DATA, 'latest-changes.csv'), toCSV(changeCols, changes));
  const logFile = path.join(DATA, 'change-log.csv');
  if (!fs.existsSync(logFile)) fs.writeFileSync(logFile, toCSV(changeCols, []));
  if (changes.length) fs.appendFileSync(logFile, changes.map(c => changeCols.map(k => q(c[k])).join(',')).join('\r\n') + '\r\n');

  const count = t => changes.filter(c => c.change_type === t).length;
  Object.assign(report, { log: LOG, result: 'ok', sitemap_ok: sitemapOk, kept_blank: keptBlank, skus: next.length, products: new Set(next.map(r => r.product_id)).size, skus_changed: changedSkus.size,
    changes: { price: count('price'), stock: count('stock'), content: count('content'), new_sku: count('new_sku'), removed_sku: count('removed_sku') } });
  fs.writeFileSync(path.join(DATA, 'run-report.json'), JSON.stringify(report, null, 2));
  log(JSON.stringify({ ...report, log: undefined, failed: failed.length, products_new_in_sitemap: added.length }));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => {
  console.error(e);
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'run-report.json'), JSON.stringify({ run_utc: now, service: PROVIDER, result: 'error', error: String(e?.stack || e), log: LOG }, null, 2));
  } catch {}
  process.exit(1);
});
