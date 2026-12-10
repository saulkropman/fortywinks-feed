# Forty Winks AU product feed

Builds a CSV feed of every product on fortywinks.com.au for the AI shopping assistant.
Runs once a day on GitHub Actions (4:23am Brisbane). Reviews are not included.

## Files (in `data/`)

| File | What it is |
|---|---|
| `fortywinks-au-products.csv` | Full feed. **One row per variant SKU** (each size, feel, colour or storage option). |
| `fortywinks-au-grouped.csv` | **One row per product.** Lists all sizes, feels, colours, SKUs, a price range, and a `variants` JSON column with each variant's SKU, options, dimensions, price and link. |
| `latest-changed-rows.csv` | Full rows for SKUs that are new or changed in the latest run. Use this for incremental updates. |
| `latest-changes.csv` | What changed in the latest run: SKU, field, old value, new value. |
| `change-log.csv` | Every change ever recorded. |
| `run-report.json` | Counts, service used and any failed pages for the latest run. |
| `product-urls.txt` | Known product pages. New ones from the sitemap are added each run. |

## Grouping variants

`product_id` is the product's page name (e.g. `crown-posture-bedding-physio-pro-advance-mattress`) and is
shared by every variant of a product, like Google Shopping's `item_group_id`. Group the main feed by it,
or use `fortywinks-au-grouped.csv`, which is already grouped. `is_default_variant` marks the variant
the page opens on.

## Columns (main feed)

- **IDs and links:** `product_id`, `sku`, `product_name`, `variant_name`, `product_url`, `variant_url` (opens the page on that exact variant, e.g. `?size=King&feel=Medium`)
- **About:** `brand` ("Forty Winks" for their own range, which has no brand on the site), `category`, `subcategory`, `summary`, `description` (includes "Five reasons why you'll love it" and "The specs"), `features` (all feature names, `|` separated), `feature_details` (JSON: title + description)
- **Options:** `size`, `feel` (firmness), `colour`, `other_options` (e.g. headboard type, storage type)
- **Size & feel:** `mattress_size_cm` (the bed size in cm, e.g. Queen = `153 x 203`, for mattresses, bases, frames, bedheads, protectors and quilts), `feel_description` (the site's wording for that feel), `feel_guide` (the site's full firmness scale, on mattresses)
- **Goes with:** `goes_with_skus` (the products the page pairs with this one, e.g. the matching base) and `goes_with` (JSON: SKU, name and link of each one that is in the feed)
- **Specs:** `dimensions` (as shown, mm), `width_mm`, `height_mm`, `length_mm`, `weight`, `warranty_years`, `care_instructions`, `tipover_warning`
- **Help:** `faqs` (JSON: `[{"q":..,"a":..}]`), `delivery_returns` (the Delivery & returns text)

Links inside text are kept as `text (https://...)`.
- **Images:** `main_image_url`, `image_urls` (JSON array, full size from Salsify)
- **Buying:** `price` (AUD, the site's default region price; set `PRICE_REGION` to `nsw`, `qld`, `sa`, `wa` etc. to change), `on_sale`, `available`, `web_sellable`, `quick_ship`
- `last_changed_utc`, `last_checked_utc`

`change_type` is one of `price`, `stock`, `content`, `new_sku`, `removed_sku`.

## How it reads the page

Every variant is in the Next.js data inside the page's HTML (the product "model"), so one fetch per
product covers all its sizes and feels. About 320 products, so about 320 fetches a day.

## Scraping services

Forty Winks blocks plain requests (HTTP 403), so pages go through a scraping service with a real browser.
Order: **Zyte** (cheap raw mode; it got every page in testing, switching to its browser only if
blocked), then **Litescrape** (browser mode, about $0.00015 a page; about 1 in 3 first tries blocked),
then ZenRows, then Bright Data. Only services
with a key set are used.

The site blocks about 1 in 3 first tries at random, so each page gets 4 tries with growing waits,
2 pages at a time. Each run first checks the main service can fetch a page. If it can't, the run moves to the next one.
Pages that fail are retried at the end through the next service.

Repo secrets (Settings > Secrets and variables > Actions):
- `ZYTE_API_KEY` (main)
- `LITESCRAPE_API_KEY` (backup)
- optional: `ZENROWS_API_KEY`, `BRIGHTDATA_API_KEY`, `BRIGHTDATA_ZONE`

To change the order, set `SERVICE_ORDER` in the workflow, e.g. `litescrape,zyte`.

## Safety

- If more than 20% of pages fail, the old feed is kept and the run is marked failed.
- A product whose page fails keeps its previous rows.
- A product is only removed after 2 runs of 404s in a row and once it has left the sitemap.
- Text that comes back blank (description, FAQs, images...) keeps its last good value.

## Run by hand

Actions tab > Refresh Forty Winks AU feed > Run workflow. Set `limit` to e.g. 5 for a quick test.
Locally: `npm run refresh` (Node 20+). `npm test` runs it against saved pages with a fake service.

Brochures are left out on purpose: no brochure column, and brochure links are removed from descriptions.
