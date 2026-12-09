// Runs the pipeline against saved pages with a fake scraping service.
// Usage: node test/mock-run.mjs <pages dir> <data dir> [bump]
// With "bump", the first product's first price goes up by $100 (to test change tracking).
import fs from 'node:fs';
import path from 'node:path';
const [pages, dir, bump] = process.argv.slice(2);
Object.assign(process.env, { DATA_DIR: dir, LITESCRAPE_API_KEY: 'test', DELAY_MS: '0', SECOND_PASS_WAIT_MS: '0', MIN_PRODUCTS: '1' });
const slugs = fs.readdirSync(pages).filter(f => f.endsWith('.html')).map(f => f.slice(0, -5)).sort();
globalThis.fetch = async (u, opts) => {
  const { url } = JSON.parse(opts.body);
  const ok = t => ({ ok: true, status: 200, text: async () => JSON.stringify({ html: t }) });
  if (url.endsWith('sitemap-products.xml')) return ok('<urlset>' + slugs.map(s => `<loc>https://www.fortywinks.com.au/products/${s}/</loc>`).join('') + '</urlset>');
  const slug = url.match(/products\/([^/]+)/)[1];
  if (!slugs.includes(slug)) return { ok: false, status: 422, text: async () => 'The page returned HTTP 404' };
  let html = fs.readFileSync(path.join(pages, slug + '.html'), 'utf8');
  if (bump && slug === slugs[0]) html = html.replace(/(\\"nsw\\":\{\\"price\\":)(\d+)/, (_, a, p) => a + (+p + 100));
  return ok(html);
};
const { main } = await import('../src/run.mjs');
await main();
