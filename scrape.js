#!/usr/bin/env node
// scrape.js — builds/updates data.json (Are.na blocks + scraped prices)
// Run: node scrape.js
// - First run: fetches all blocks, scrapes prices, writes data.json
// - Subsequent runs: only fetches new blocks added to the channel since last run
//   and scrapes prices for those. Nothing is overwritten.

const fs   = require('fs');
const http = require('https');

const CHANNEL_SLUG = 'appartment-artifacts';
const API_BASE     = 'https://api.are.na/v2';
const OUTPUT_FILE  = 'data.json';

// ── Helpers ───────────────────────────────────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function get(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5',
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

// ── Price extraction strategies ───────────────────────────────────────────

function extractJsonLd(html) {
  const matches = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of matches) {
    try {
      const data = JSON.parse(m[1]);
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        const product = item['@type'] === 'Product' ? item
          : item['@graph']?.find(n => n['@type'] === 'Product');
        if (!product) continue;
        const offer = Array.isArray(product.offers) ? product.offers[0] : product.offers;
        if (!offer) continue;
        const price = parseFloat(offer.price ?? offer.lowPrice);
        if (!isNaN(price) && price > 0) return { price, currency: offer.priceCurrency || 'USD' };
      }
    } catch {}
  }
  return null;
}

function extractOgPrice(html) {
  const m = html.match(/<meta[^>]+property=["']og:price:amount["'][^>]*content=["']([^"']+)["']/i)
           || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:price:amount["']/i);
  if (m) {
    const price = parseFloat(m[1]);
    if (!isNaN(price) && price > 0) return { price, currency: 'USD' };
  }
  return null;
}

function extractMetaPrice(html) {
  const m = html.match(/"price":\s*(\d+(?:\.\d+)?)/);
  if (m) {
    const raw = parseFloat(m[1]);
    const price = raw > 1000 && !m[1].includes('.') ? raw / 100 : raw;
    if (!isNaN(price) && price > 0) return { price, currency: 'USD' };
  }
  return null;
}

async function tryShopifyJson(url) {
  try {
    const u = new URL(url);
    const match = u.pathname.match(/^(\/products\/[^/?#]+)/);
    if (!match) return null;

    // Fetch product.json and the page HTML in parallel
    const [jsonRes, htmlRes] = await Promise.all([
      fetch(`${u.origin}${match[1]}.json`, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(10000),
      }),
      fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(10000),
      }),
    ]);
    if (!jsonRes.ok) return null;

    const data = await jsonRes.json();
    const variant = data?.product?.variants?.[0];
    if (!variant?.price) return null;

    // Detect actual store currency from page HTML (Shopify exposes it as Shopify.currency.active)
    let currency = 'USD';
    if (htmlRes.ok) {
      const html = await htmlRes.text();
      const m = html.match(/Shopify\.currency\s*=\s*\{[^}]*"active"\s*:\s*"([A-Z]{3})"/);
      const m2 = html.match(/data-currency="([A-Z]{3})"/);
      const m3 = html.match(/"currency"\s*:\s*"([A-Z]{3})"/);
      currency = m?.[1] || m2?.[1] || m3?.[1] || 'USD';
    }

    return { price: parseFloat(variant.price), currency, via: 'shopify' };
  } catch { return null; }
}

async function scrapePrice(url) {
  const domain = new URL(url).hostname;

  if (domain.includes('consumerreports.org')) return { price: null, note: 'review site' };

  const shopify = await tryShopifyJson(url);
  if (shopify) return shopify;

  try {
    const html = await (await get(url)).text();
    return extractJsonLd(html) || extractOgPrice(html) || extractMetaPrice(html)
      || { price: null, note: 'no price found' };
  } catch (err) {
    return { price: null, note: err.message };
  }
}

// ── Exchange rates ────────────────────────────────────────────────────────
// Free, no API key required: open.er-api.com

async function fetchRates() {
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    console.log(`Exchange rates fetched (base: USD, updated: ${data.time_last_update_utc})`);
    return data.rates; // { EUR: 0.92, KRW: 1340, DKK: 6.9, … }
  } catch (err) {
    console.warn(`Could not fetch exchange rates: ${err.message}. Non-USD prices will be stored unconverted.`);
    return null;
  }
}

function toUSD(price, currency, rates) {
  if (!rates || currency === 'USD' || !currency) return price;
  const rate = rates[currency];
  if (!rate) return null; // unknown currency
  return Math.round((price / rate) * 100) / 100;
}

// ── Are.na API ────────────────────────────────────────────────────────────

async function fetchAllBlocks() {
  const res = await fetch(`${API_BASE}/channels/${CHANNEL_SLUG}/contents?per=100`);
  if (!res.ok) throw new Error(`Are.na API error ${res.status}`);
  const data = await res.json();
  return data.contents || [];
}

// Slim down block data to only what the UI needs
function slimBlock(b) {
  return {
    id:           b.id,
    title:        b.title || b.generated_title || '',
    description:  b.description || '',
    source_url:   b.source?.url || '',
    source_title: b.source?.title || '',
    provider:     b.source?.provider?.name || '',
    image_thumb:  b.image?.thumb?.url || '',
    image_display: b.image?.display?.url || '',
    class:        b.class,
    connected_at: b.connected_at,
    created_at:   b.created_at,
  };
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main() {
  // Load existing cache
  let cache = { blocks: {}, prices: {}, updatedAt: null };
  if (fs.existsSync(OUTPUT_FILE)) {
    try { cache = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf8')); }
    catch { console.warn('Could not parse existing data.json, starting fresh.'); }
  }

  // Fetch live exchange rates
  const rates = await fetchRates();

  console.log('\nFetching Are.na channel…');
  const rawBlocks = await fetchAllBlocks();

  // Find new blocks not yet in cache
  const newBlocks = rawBlocks.filter(b => !cache.blocks[b.id]);
  console.log(`${rawBlocks.length} total blocks, ${newBlocks.length} new since last run.\n`);

  // Add new blocks to cache
  for (const b of newBlocks) {
    cache.blocks[b.id] = slimBlock(b);
  }

  // Scrape prices only for blocks that have a source URL and no price yet
  const toScrape = rawBlocks.filter(b => {
    if (!b.source?.url) return false;
    const existing = cache.prices[b.id];
    return !existing || existing.price === null;
  });

  if (toScrape.length > 0) {
    console.log(`Scraping prices for ${toScrape.length} items…`);
    for (const b of toScrape) {
      const label = (b.title || b.generated_title || 'Untitled').slice(0, 50);
      process.stdout.write(`  [${b.id}] ${label}… `);
      const result = await scrapePrice(b.source.url);
      const price_usd = result.price ? toUSD(result.price, result.currency, rates) : null;
      cache.prices[b.id] = { ...result, price_usd, scrapedAt: new Date().toISOString() };
      if (result.price) {
        const converted = price_usd && result.currency !== 'USD'
          ? ` → $${price_usd} USD` : '';
        console.log(`${result.currency || 'USD'} ${result.price}${converted}`);
      } else {
        console.log(`✗ ${result.note || 'not found'}`);
      }
      await sleep(600);
    }
  } else {
    console.log('No new items to scrape.');
  }

  // Fix any existing cached entries that have a non-USD currency but no price_usd
  if (rates) {
    let fixed = 0;
    for (const [id, p] of Object.entries(cache.prices)) {
      if (p.price && p.currency && p.currency !== 'USD' && !p.price_usd) {
        const price_usd = toUSD(p.price, p.currency, rates);
        if (price_usd) {
          cache.prices[id] = { ...p, price_usd };
          fixed++;
        }
      }
    }
    if (fixed > 0) console.log(`\nConverted ${fixed} existing non-USD prices to USD.`);
  }

  cache.updatedAt = new Date().toISOString();
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(cache, null, 2));

  const found = Object.values(cache.prices).filter(p => p.price).length;
  const total = Object.values(cache.prices).length;
  console.log(`\nDone. ${found}/${total} prices cached → ${OUTPUT_FILE}`);
}

main().catch(err => { console.error(err); process.exit(1); });
