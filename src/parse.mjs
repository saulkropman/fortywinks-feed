// Parses a Forty Winks product page (PDP) into one row per variant SKU.
// All the data comes from the Next.js flight payload in the page's HTML: the product
// "model" holds every variant (size, feel, colour...), so one fetch covers them all.
import { decodeFlight, grabJSON, resolveRef, reactText } from './flight.mjs';

export const BASE = 'https://www.fortywinks.com.au';
// Price depends on region (qld/nsw/sa/wa/ss and the dearer remote fnq/wareg). Default: the region the
// site itself shows by default (model.priceRegion, "ss"), which matches the page's Google data.
const PRICE_REGION = process.env.PRICE_REGION || '';

export const COLUMNS = [
  'product_id', 'sku', 'product_name', 'variant_name', 'brand', 'category', 'subcategory',
  'product_url', 'variant_url', 'is_default_variant',
  'size', 'feel', 'colour', 'other_options', 'mattress_size_cm', 'feel_description',
  'price', 'on_sale', 'available', 'web_sellable', 'quick_ship',
  'summary', 'description', 'features', 'feature_details',
  'dimensions', 'width_mm', 'height_mm', 'length_mm', 'weight', 'warranty_years',
  'care_instructions', 'tipover_warning', 'faqs', 'delivery_returns', 'feel_guide',
  'goes_with_skus', 'goes_with',
  'main_image_url', 'image_urls',
  'last_changed_utc', 'last_checked_utc',
];

// Columns that are the same for every variant of a product (used for the grouped file).
export const PRODUCT_COLUMNS = ['product_id', 'product_name', 'brand', 'category', 'subcategory', 'product_url',
  'summary', 'description', 'features', 'warranty_years', 'care_instructions', 'tipover_warning', 'faqs',
  'delivery_returns', 'feel_guide', 'main_image_url'];

const clean = s => String(s ?? '').replace(/ /g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const decodeEntities = s => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/&ldquo;|&rdquo;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n));

// Description HTML to readable text: headings become "## ", list items "- ", strong labels kept.
export function htmlToText(html) {
  return clean(decodeEntities(String(html || '')
    // No brochures: drop any paragraph/list item linking a PDF or mentioning a brochure
    .replace(/<(p|li)[^>]*>(?:(?!<\/\1>)[\s\S])*?(\.pdf|brochure)(?:(?!<\/\1>)[\s\S])*?<\/\1>/gi, '')
    .replace(/<a [^>]*href="[^"]+\.pdf"[^>]*>[\s\S]*?<\/a>/gi, '')
    .replace(/See details <a [^>]*href="([^"]+)"[^>]*>\s*here\s*<\/a>\.?/gi, (_, h) => 'Details: ' + (h.startsWith('/') ? BASE + h : h))
    .replace(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi, (_, href, t) => {
      const url = href.startsWith('/') ? BASE + href : href;
      const label = t.replace(/<[^>]+>/g, '').trim();
      return /^(see details|click )?here\.?$|^see details here\.?$/i.test(label) ? 'Details: ' + url : `${label} (${url})`;
    })
    .replace(/<h[1-6][^>]*>/gi, '\n## ').replace(/<\/h[1-6]>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ').replace(/<\/(p|ul|ol|div)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')));
}

// "## Question\n\nAnswer" markdown into Q/A pairs.
export function parseFaqs(md) {
  const out = [];
  for (const block of String(md || '').split(/^##\s+/m).slice(1)) {
    const [q, ...rest] = block.split('\n');
    const a = clean(rest.join('\n'));
    if (q.trim()) out.push({ q: q.trim(), a });
  }
  return out;
}

const slugOf = u => (u.match(/\/products\/([^/?#]+)/) || [])[1] || '';
const productIdOf = (model, url) => slugOf(model.productUrl || '') || slugOf(url);

function parseDims(d) {
  const get = k => (String(d || '').match(new RegExp(k + '\\s*(\\d+(?:\\.\\d+)?)')) || [])[1] || '';
  return { width_mm: get('W'), height_mm: get('H'), length_mm: get('L') };
}

function priceFor(prices, region) {
  if (!prices) return '';
  if (typeof prices.price === 'number') return prices.price; // some pages already pick a region
  const p = prices[PRICE_REGION || region] || prices.ss || prices.nsw || Object.values(prices)[0];
  return p?.price ?? '';
}

function readLD(html) {
  for (const m of html.matchAll(/<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/gs)) {
    try {
      const j = JSON.parse(m[1]);
      const p = (Array.isArray(j) ? j : [j]).find(x => x['@type'] === 'Product');
      if (p) return p;
    } catch {}
  }
  return {};
}

const title = s => String(s || '').toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());

export function parseProduct(html, url) {
  const { text, rows } = decodeFlight(html);
  const at = text.indexOf('"model":{"axes"');
  if (at < 0) return { ok: false, rows: [], reason: 'no product model in page' };
  let model;
  try { model = JSON.parse(grabJSON(text, at + 8)); } catch (e) { return { ok: false, rows: [], reason: 'bad model JSON: ' + e.message }; }
  if (!Array.isArray(model.variants) || !model.variants.length) return { ok: false, rows: [], reason: 'no variants' };

  const ld = readLD(html);
  const cats = Array.isArray(ld.category) ? ld.category : ld.category ? [ld.category] : [];
  const features = new Map((model.allFeatures || []).map(f => [f.id, f]));
  const productId = productIdOf(model, url);
  const productUrl = BASE + '/products/' + productId + '/';

  // Delivery & returns accordion (same for all variants)
  let delivery = '';
  // The body is either a reference ("$L94") or the element tree inline.
  const acc = text.match(/"id":"delivery-returns","label":"[^"]*","body":/);
  if (acc) {
    const start = acc.index + acc[0].length;
    let body;
    if (text[start] === '"') body = JSON.parse(text.slice(start, text.indexOf('"', start + 1) + 1));
    else { try { body = JSON.parse(grabJSON(text, start)); } catch { body = ''; } }
    delivery = clean(reactText(body, rows));
  }

  // Axis labels: values like "natural" are shown as "Natural"
  const axisLabel = {};
  for (const ax of model.axes || []) for (const o of ax.options || []) axisLabel[ax.key + '|' + o.value] = o.label || o.value;

  // Size & feel guide (mattresses and bases): cm sizes per bed size, and the firmness scale.
  // Fallback: the site's own mattress size table (from its size guide), for pages without the guide.
  const sizeCm = new Map([['single', '92 x 188'], ['long single', '92 x 203'], ['king single', '107 x 203'], ['double', '138 x 188'],
    ['queen', '153 x 203'], ['king', '183 x 203'], ['super king', '203 x 203']]);
  let feelGuide = '';
  const gi = text.indexOf('"sizeFeelGuide":{');
  if (gi >= 0) {
    try {
      const g = JSON.parse(grabJSON(text, gi + 16));
      for (const it of g.sizing?.items || []) if (it.metric?.width) sizeCm.set(it.name.toLowerCase(), `${parseFloat(it.metric.width)} x ${parseFloat(it.metric.length)}`);
      if ((model.axes || []).some(a => a.key === 'feel') && g.feel?.items?.length)
        feelGuide = clean([g.feel.intro, ...g.feel.items.map(i => `- ${i.name}: ${i.description}`)].join('\n'));
    } catch {}
  }
  const isBed = /mattress|bases|bed frames|bedheads|protector|quilt|bunk|trundle/i.test(cats.join(' ') + ' ' + (ld.name || ''));

  const def = model.defaultSelections || {};
  const out = [];
  for (const v of model.variants) {
    const sel = { ...(v.selections || {}) };
    // Some products (e.g. pillows) only show colour in the variant link
    if (!sel.colour) { const c = (String(v.productUrl || '').match(/[?&]colour=([^&]+)/) || [])[1]; if (c) sel.colour = decodeURIComponent(c.replace(/\+/g, ' ')); }
    const descHtml = resolveRef(rows, v.description);
    const description = htmlToText(typeof descHtml === 'string' ? descHtml : '');
    const feats = (v.productFeatureKeys || []).map(k => features.get(k)).filter(Boolean);
    const images = (v.images || []).map(i => i.src).filter(Boolean);
    const faqs = parseFaqs(v.faqs);
    const other = Object.fromEntries(Object.entries(sel).filter(([k]) => !['size', 'feel', 'colour'].includes(k)));
    const comfort = feats.find(f => /comfort level/i.test(f.title));
    const isDefault = model.variants.length === 1 || (Object.keys(def).length > 0 && Object.entries(def).every(([k, val]) => (v.selections || {})[k] === val));
    out.push({
      product_id: productId,
      sku: v.sku || v.id,
      product_name: ld.name || String(v.name || '').split(',')[0],
      variant_name: v.name || '',
      brand: ld.brand?.name || 'Forty Winks', // their own range has no brand on the site
      category: title(cats[0]),
      subcategory: title(cats[1]),
      product_url: productUrl,
      variant_url: v.productUrl ? BASE + v.productUrl.replace(/^(\/products\/[^/?]+)(\?|$)/, '$1/$2') : productUrl,
      is_default_variant: isDefault ? 'true' : 'false',
      size: sel.size || '',
      feel: sel.feel || '',
      colour: sel.colour ? (axisLabel['colour|' + sel.colour] || title(sel.colour)) : '',
      mattress_size_cm: isBed && sel.size ? (sizeCm.get(String(sel.size).toLowerCase()) || '') : '',
      feel_description: comfort ? `${comfort.title}: ${comfort.description}` : '',
      other_options: Object.keys(other).length ? Object.entries(other).map(([k, val]) => `${k.replace(/_/g, ' ')}: ${val}`).join(' | ') : '',
      price: priceFor(v.prices, model.priceRegion),
      on_sale: v.saleFlags?.onSale ? 'true' : 'false',
      available: v.available === false ? 'false' : 'true',
      web_sellable: v.isWebSellable === false ? 'false' : 'true',
      quick_ship: v.isQuickShipAvailable ? 'true' : 'false',
      summary: clean(v.productSummary),
      description,
      features: feats.map(f => f.title).join(' | '),
      feature_details: JSON.stringify(feats.map(f => ({ title: f.title, description: f.description }))),
      dimensions: v.dimensions || '',
      ...parseDims(v.dimensions),
      weight: v.weight || '',
      warranty_years: v.warranty || '',
      care_instructions: clean(v.careInstructions),
      tipover_warning: v.hasTipoverWarning ? 'true' : 'false',
      faqs: JSON.stringify(faqs),
      delivery_returns: delivery,
      feel_guide: feelGuide,
      goes_with_skus: (v.associatedProductKeys || []).join(' | '),
      goes_with: '', // filled in by run.mjs from the feed (name + link of each SKU)
      main_image_url: images[0] || '',
      image_urls: JSON.stringify(images),
    });
  }
  if (!out.some(r => r.is_default_variant === 'true')) out[0].is_default_variant = 'true';
  return { ok: true, rows: out };
}
