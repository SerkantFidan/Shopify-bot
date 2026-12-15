import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import path from 'path';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';

dotenv.config();
const app = express();
app.use(cors());
app.use(express.static('public'));
app.use(express.json({ limit: '4mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

const ai = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;
const SCRAPER_KEY = process.env.SCRAPER_API_KEY || '33f287156d4549778f8ba339317a4f66aee45a921e4';
const SHOP = process.env.SHOPIFY_STORE_DOMAIN;
const CLIENT_ID = process.env.SHOPIFY_CLIENT_ID;
const CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET;
const ADMIN_PASS = process.env.ADMIN_PASSWORD || 'change-me';
const API_VERSION = '2026-01';

let cachedToken = null;
let tokenExpiresAt = 0;
const pendingApprovals = [];

async function getAdminToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
  const res = await fetch(`https://${SHOP}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET }),
  });
  const data = await res.json();
  if (!data.access_token) throw new Error(`Token error: ${JSON.stringify(data)}`);
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + (data.expires_in - 300) * 1000;
  return cachedToken;
}

async function shopifyGraphQL(query, variables = {}) {
  const token = await getAdminToken();
  const response = await fetch(`https://${SHOP}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables }),
  });
  const json = await response.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

async function publishToAllChannels(resourceId) {
  const pubData = await shopifyGraphQL(`{ publications(first: 10) { edges { node { id } } } }`);
  const input = pubData.publications.edges.map(({ node }) => ({ publicationId: node.id }));
  if (input.length) {
    await shopifyGraphQL(`mutation pub($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { message } } }`, { id: resourceId, input });
  }
}

async function findOrCreateCollection(title, productId) {
  const search = await shopifyGraphQL(`query findCol($q: String!) { collections(first: 5, query: $q) { edges { node { id title } } } }`, { q: `title:'${title.replace(/'/g, "\\'")}'` });
  const existing = search.collections.edges.find(({ node }) => node.title.toLowerCase() === title.trim().toLowerCase())?.node;
  if (existing) {
    await shopifyGraphQL(`mutation addProd($id: ID!, $productIds: [ID!]!) { collectionAddProducts(id: $id, productIds: $productIds) { userErrors { message } } }`, { id: existing.id, productIds: [productId] });
    return existing.id;
  }
  const created = await shopifyGraphQL(`mutation createCol($input: CollectionInput!) { collectionCreate(input: $input) { collection { id } userErrors { message } } }`, { input: { title: title.trim(), products: [productId] } });
  const colId = created.collectionCreate.collection?.id;
  if (colId) await publishToAllChannels(colId).catch(() => {});
  return colId;
}

function parseHafeleUrl(rawUrl) {
  const u = new URL(rawUrl.trim());
  const parts = u.pathname.split('/').filter(Boolean);
  const prodIdx = parts.indexOf('product');
  const slug = prodIdx !== -1 && parts[prodIdx + 1] ? parts[prodIdx + 1] : parts[0] || 'hafele-product';
  const pathSku = prodIdx !== -1 && parts[prodIdx + 2] ? parts[prodIdx + 2] : '';
  const masterSku = u.searchParams.get('MasterSKU') || '';
  const sku = pathSku || masterSku;
  const formattedSku = /^\d{8}$/.test(sku) ? `${sku.slice(0, 3)}.${sku.slice(3, 5)}.${sku.slice(5)}` : sku;
  const cleanTitle = slug.replace(/-/g, ' ').replace(/\bhaefele\b/gi, 'Häfele').replace(/\bkesseboehmer\b/gi, 'Kesseböhmer').replace(/\b\w/g, c => c.toUpperCase()).trim();
  return { title: cleanTitle, sku: formattedSku || sku, rawSku: sku, masterSku };
}

function decodeHtml(str = '') {
  return str.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
}

function upgradeImageRes(rawUrl) {
  const clean = decodeHtml(rawUrl).split('#')[0];
  if (clean.includes('images.hafele.com/is/image/')) {
    const base = clean.split('?')[0];
    return `${base}?wid=1000&hei=1000&fmt=jpg`;
  }
  return clean;
}

function isBannerOrChromeImage(url, alt = '') {
  const combined = `${url} ${alt}`.toLowerCase();
  return /logo|icon|flag|badge|sprite|placeholder|svg|banner|catalog|complete|solutions|inspiration|2025|2026|header|footer|promo|megamenu|nav/.test(combined);
}

async function fetchRenderedHtml(targetUrl) {
  if (!SCRAPER_KEY) throw new Error('SCRAPER_API_KEY is missing');
  const attempts = [
    `https://api.scrape.do/?token=${encodeURIComponent(SCRAPER_KEY)}&url=${encodeURIComponent(targetUrl)}&render=true&geoCode=us&waitUntil=load&customWait=3000`,
    `https://api.scrape.do/?token=${encodeURIComponent(SCRAPER_KEY)}&url=${encodeURIComponent(targetUrl)}&render=true`
  ];
  let lastStatus = '';
  for (const apiUrl of attempts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const res = await fetch(apiUrl, { signal: controller.signal });
      const text = await res.text();
      if (res.ok && text.length > 2000 && !/Access Denied|Reference #[0-9a-f.]+/i.test(text)) {
        return text;
      }
      lastStatus = `HTTP ${res.status}: ${text.slice(0, 120)}`;
    } catch (err) {
      lastStatus = err.message;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Scrape failed (${lastStatus})`);
}

async function scrapeRenderedHafeleProduct(url, customPrice) {
  const parsed = parseHafeleUrl(url);
  const html = await fetchRenderedHtml(url);

  let title = '', subtitle = '', price = '', sku = '';
  const ldImages = [];
  const galleryImages = [];
  const skuMatchedImages = [];

  // 1. JSON-LD Product schema (cleanest source of product-only photos)
  const ldMatches = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of ldMatches) {
    try {
      const obj = JSON.parse(m[1].trim());
      const nodes = Array.isArray(obj) ? obj : (obj['@graph'] || [obj]);
      for (const n of nodes) {
        if (n['@type'] === 'Product') {
          if (n.name) title = decodeHtml(n.name);
          if (n.description) subtitle = decodeHtml(n.description);
          if (n.sku) sku = decodeHtml(String(n.sku));
          const imgs = Array.isArray(n.image) ? n.image : (n.image ? [n.image] : []);
          imgs.forEach(img => {
            const u = typeof img === 'string' ? img : img?.url;
            if (u && u.startsWith('http') && !isBannerOrChromeImage(u)) {
              ldImages.push(upgradeImageRes(u));
            }
          });
          const offer = Array.isArray(n.offers) ? n.offers[0] : n.offers;
          if (offer?.price) price = String(offer.price);
        }
      }
    } catch {}
  }

  // 2. Rendered DOM title, subtitle, SKU, and price
  if (!title) {
    const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, '');
    if (h1) title = decodeHtml(h1);
  }
  if (!subtitle) {
    const sub = html.match(/<h1[^>]*>[\s\S]*?<\/h1>\s*<(?:p|div|h2)[^>]*>([\s\S]*?)<\/(?:p|div|h2)>/i)?.[1]?.replace(/<[^>]+>/g, '');
    if (sub && sub.length > 8 && sub.length < 400) subtitle = decodeHtml(sub);
  }
  if (!sku) {
    const itemNo = html.match(/Item\s*no\.?\s*([0-9]{3}\.[0-9]{2}\.[0-9]{3})/i)?.[1];
    if (itemNo) sku = itemNo;
  }
  if (!price) {
    const priceMatch = html.match(/\$\s*(\d{1,4}(?:,\d{3})*\.\d{2})\s*(?:Per|Suggested|Each|Set)?/i)
      || html.match(/"price"\s*:\s*"?(\d+(?:\.\d{1,2})?)"?/i);
    if (priceMatch) price = priceMatch[1].replace(/,/g, '');
  }

  const finalSku = sku || parsed.sku || parsed.masterSku || '';
  const baseTitle = title || parsed.title;
  const finalTitle = finalSku && !baseTitle.includes(finalSku) ? `${baseTitle} (${finalSku})` : baseTitle;
  const rawPrice = customPrice || price || '0.00';
  const finalPrice = !isNaN(parseFloat(rawPrice)) ? parseFloat(rawPrice).toFixed(2) : '0.00';

  // 3. Isolate main product content area (everything after <h1> up to footer/manuals) so top-nav banners are excluded
  const h1Pos = html.search(/<h1\b/i);
  const productBodyHtml = h1Pos !== -1 ? html.slice(h1Pos, h1Pos + 65000) : html;

  const skuDigits = finalSku.replace(/\./g, '');
  const masterDigits = parsed.masterSku.replace(/^P-/i, '');
  const titleWords = baseTitle.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 4 && w !== 'hafele' && w !== 'häfele');

  // Inspect <img> tags inside the product section
  const imgTagMatches = [...productBodyHtml.matchAll(/<img\b[^>]*>/gi)];
  for (const tagMatch of imgTagMatches) {
    const tag = tagMatch[0];
    const src = tag.match(/\b(?:src|data-src|data-zoom-image|data-large)=["']([^"']+)["']/i)?.[1] || '';
    const alt = tag.match(/\balt=["']([^"']*)["']/i)?.[1] || '';
    if (!src) continue;
    const fullUrl = src.startsWith('http') ? src : (src.startsWith('/') ? `https://www.hafele.com${src}` : '');
    if (!fullUrl || !/images\.hafele\.com|\/INTERSHOP\/static\//i.test(fullUrl)) continue;
    if (isBannerOrChromeImage(fullUrl, alt)) continue;

    const upgraded = upgradeImageRes(fullUrl);
    const altLower = alt.toLowerCase();
    const matchesSku = (skuDigits && fullUrl.includes(skuDigits)) || (masterDigits && fullUrl.includes(masterDigits));
    const matchesTitle = titleWords.some(w => altLower.includes(w));

    if (matchesSku) skuMatchedImages.push(upgraded);
    else if (matchesTitle || /gallery|carousel|product|pdp|zoom|thumb/i.test(tag)) galleryImages.push(upgraded);
  }

  // Also check any raw images.hafele.com URLs in productBodyHtml that contain the SKU or MasterSKU
  const rawCdnMatches = productBodyHtml.match(/https:\/\/images\.hafele\.com\/is\/image\/hafele\/[^"'\s)]+/gi) || [];
  for (const rawU of rawCdnMatches) {
    if (isBannerOrChromeImage(rawU)) continue;
    const upgraded = upgradeImageRes(rawU);
    if ((skuDigits && upgraded.includes(skuDigits)) || (masterDigits && upgraded.includes(masterDigits))) {
      skuMatchedImages.push(upgraded);
    }
  }

  // Prioritize: SKU-matched images -> JSON-LD product images -> Product-section gallery images
  const combinedImages = [...new Set([
    ...skuMatchedImages,
    ...ldImages,
    ...galleryImages
  ])].slice(0, 6);

  const textSnippet = decodeHtml(
    productBodyHtml.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
  ).slice(0, 4500);

  return {
    title: finalTitle,
    subtitle: subtitle || baseTitle,
    sku: finalSku,
    price: finalPrice,
    images: combinedImages,
    textSnippet
  };
}

async function uploadImageBufferToShopify(imageUrl, filename) {
  const fetchTargets = [imageUrl];
  if (SCRAPER_KEY) {
    fetchTargets.push(`https://api.scrape.do/?token=${encodeURIComponent(SCRAPER_KEY)}&url=${encodeURIComponent(imageUrl)}`);
  }

  let buffer = null;
  let mimeType = 'image/jpeg';
  for (const targetUrl of fetchTargets) {
    try {
      const imgRes = await fetch(targetUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.hafele.com/' }
      });
      if (!imgRes.ok) continue;
      const buf = Buffer.from(await imgRes.arrayBuffer());
      if (buf.length > 1500) {
        buffer = buf;
        mimeType = imgRes.headers.get('content-type') || 'image/jpeg';
        break;
      }
    } catch {}
  }
  if (!buffer) return null;

  const staged = await shopifyGraphQL(
    `mutation staged($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets { url resourceUrl parameters { name value } }
        userErrors { message }
      }
    }`,
    { input: [{ filename, mimeType, resource: 'PRODUCT_IMAGE', fileSize: String(buffer.length), httpMethod: 'POST' }] }
  );
  const target = staged.stagedUploadsCreate.stagedTargets?.[0];
  if (!target) return null;

  const form = new FormData();
  for (const p of target.parameters) form.append(p.name, p.value);
  form.append('file', new Blob([buffer], { type: mimeType }), filename);

  const upRes = await fetch(target.url, { method: 'POST', body: form });
  if (!upRes.ok) return null;
  return target.resourceUrl;
}

async function createShopifyProductFromPayload(payload) {
  const pRes = await shopifyGraphQL(
    `mutation createProd($input: ProductInput!) {
      productCreate(input: $input) {
        product { id variants(first: 1) { edges { node { id } } } }
        userErrors { field message }
      }
    }`,
    {
      input: {
        title: payload.title,
        descriptionHtml: payload.descriptionHtml,
        status: payload.status || 'DRAFT',
        vendor: payload.vendor || 'Häfele',
        tags: ['Hafele', 'Häfele']
      }
    }
  );
  const prod = pRes.productCreate.product;
  if (!prod) throw new Error(JSON.stringify(pRes.productCreate.userErrors));

  const variantId = prod.variants.edges[0]?.node?.id;
  if (variantId) {
    const variantInput = { id: variantId, price: String(payload.price || '0.00'), inventoryPolicy: 'CONTINUE' };
    if (payload.sku) variantInput.inventoryItem = { sku: payload.sku };
    await shopifyGraphQL(
      `mutation updateVar($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { message } }
      }`,
      { productId: prod.id, variants: [variantInput] }
    );
  }

  const imageList = Array.isArray(payload.images) ? payload.images : [];
  if (imageList.length) {
    const media = [];
    for (let i = 0; i < imageList.length; i++) {
      const stagedUrl = await uploadImageBufferToShopify(imageList[i], `${(payload.sku || 'hafele').replace(/[^a-z0-9]/gi, '_')}_${i + 1}.jpg`).catch(() => null);
      if (stagedUrl) media.push({ originalSource: stagedUrl, mediaContentType: 'IMAGE', alt: payload.title });
    }
    if (media.length) {
      await shopifyGraphQL(
        `mutation addMedia($productId: ID!, $media: [CreateMediaInput!]!) {
          productCreateMedia(productId: $productId, media: $media) { mediaUserErrors { message } }
        }`,
        { productId: prod.id, media }
      ).catch(() => {});
    }
  }

  if (payload.collectionTitle) await findOrCreateCollection(payload.collectionTitle, prod.id);
  if (payload.status === 'ACTIVE') await publishToAllChannels(prod.id).catch(() => {});
  return prod.id;
}

function requireAdmin(req, res, next) {
  const pass = req.headers['x-admin-password'] || req.query.password;
  if (pass !== ADMIN_PASS) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

function verifyShopifyWebhook(req, res, next) {
  const hmac = req.get('X-Shopify-Hmac-Sha256');
  const hash = crypto.createHmac('sha256', process.env.SHOPIFY_WEBHOOK_SECRET || '').update(req.rawBody, 'utf8').digest('base64');
  if (hash !== hmac) return res.status(401).send('Invalid signature');
  next();
}

app.get('/admin', (req, res) => res.sendFile(path.resolve('public/admin.html')));

app.post('/api/drafts/bulk-urls', requireAdmin, async (req, res) => {
  try {
    const { lines, collectionTitle = 'Hafele', status = 'DRAFT' } = req.body;
    const rawLines = String(lines || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!rawLines.length) return res.status(400).json({ error: 'Paste at least one URL.' });

    const scraped = [];
    for (const line of rawLines) {
      const [urlPart, customPrice] = line.split('|').map(s => s.trim());
      if (!urlPart.startsWith('http')) continue;
      const item = await scrapeRenderedHafeleProduct(urlPart, customPrice);
      scraped.push(item);
    }

    let aiMap = {};
    if (ai && scraped.length) {
      try {
        const promptLines = scraped.map((it, i) => `${i}: Title="${it.title}" | SKU="${it.sku}" | Subtitle="${it.subtitle}" | PageText="${it.textSnippet.slice(0, 1200)}"`).join('\n');
        const aiRes = await ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: `Write clean Shopify HTML product descriptions (<p>, <ul>, <li> tags only) for KCA Depot for each Häfele item below using the exact specs, finishes, capacity, and dimensions found in the text. Return ONLY valid JSON mapping index ("0", "1", ...) to HTML string:\n${promptLines}`
        });
        const m = (aiRes.text || '').match(/\{[\s\S]*\}/);
        if (m) aiMap = JSON.parse(m[0]);
      } catch {}
    }

    for (let i = 0; i < scraped.length; i++) {
      const it = scraped[i];
      const descriptionHtml = aiMap[String(i)] || `<p>${it.subtitle}</p><ul><li><strong>Brand:</strong> Häfele</li>${it.sku ? `<li><strong>Item No.:</strong> ${it.sku}</li>` : ''}</ul>`;
      const msrpNum = parseFloat(it.price) || 0;
      const tierPreview = msrpNum > 0
        ? ` | W:$${(msrpNum * 0.5).toFixed(2)} D:$${(msrpNum * 0.7).toFixed(2)} C:$${(msrpNum * 0.85).toFixed(2)}`
        : '';

      pendingApprovals.unshift({
        id: crypto.randomUUID(),
        type: 'CREATE_PRODUCT',
        summary: `[${status}] ${it.title} — MSRP $${it.price}${tierPreview} | ${it.images.length} photo(s) [Collection: ${collectionTitle}]`,
        payload: {
          title: it.title,
          price: it.price,
          sku: it.sku,
          vendor: 'Häfele',
          collectionTitle,
          descriptionHtml,
          images: it.images,
          status
        }
      });
    }

    res.json({ success: true, count: scraped.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/approvals', requireAdmin, (req, res) => res.json({ items: pendingApprovals }));

app.post('/api/approvals/approve-all', requireAdmin, async (req, res) => {
  let approvedCount = 0;
  const errors = [];
  for (const item of [...pendingApprovals]) {
    try {
      if (item.type === 'CREATE_PRODUCT') await createShopifyProductFromPayload(item.payload);
      else if (item.type === 'TAG_CUSTOMER') await shopifyGraphQL(`mutation addTags($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }`, { id: item.payload.customerId, tags: item.payload.tags });
      const idx = pendingApprovals.findIndex(x => x.id === item.id);
      if (idx !== -1) pendingApprovals.splice(idx, 1);
      approvedCount++;
    } catch (err) { errors.push(`${item.summary}: ${err.message}`); }
  }
  res.json({ success: true, approvedCount, errors });
});

app.post('/api/approvals/:id/approve', requireAdmin, async (req, res) => {
  const idx = pendingApprovals.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const item = pendingApprovals[idx];
  try {
    if (item.type === 'CREATE_PRODUCT') await createShopifyProductFromPayload(item.payload);
    else if (item.type === 'TAG_CUSTOMER') await shopifyGraphQL(`mutation addTags($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }`, { id: item.payload.customerId, tags: item.payload.tags });
    pendingApprovals.splice(idx, 1);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/approvals/:id/reject', requireAdmin, (req, res) => {
  const idx = pendingApprovals.findIndex(x => x.id === req.params.id);
  if (idx !== -1) pendingApprovals.splice(idx, 1);
  res.json({ success: true });
});

app.post('/api/chat', async (req, res) => {
  try {
    if (!ai) return res.json({ reply: 'Assistant is offline.' });
    const { message } = req.body;
    const catalogData = await shopifyGraphQL(`{ products(first: 15, query: "status:ACTIVE") { edges { node { title priceRangeV2 { minVariantPrice { amount currencyCode } } totalInventory } } } }`);
    const productsContext = catalogData.products.edges.map(({ node }) => `- ${node.title}: ${node.priceRangeV2.minVariantPrice.amount} ${node.priceRangeV2.minVariantPrice.currencyCode} (Stock: ${node.totalInventory})`).join('\n');
    const response = await ai.models.generateContent({ model: 'gemini-3.5-flash-lite', contents: message, config: { systemInstruction: `You are a helpful Shopify store assistant for KCA Depot. Use ONLY this catalog:\n${productsContext}` } });
    res.json({ reply: response.text });
  } catch { res.status(500).json({ error: 'Assistant unavailable' }); }
});

app.post('/webhooks/orders-create', verifyShopifyWebhook, (req, res) => {
  res.status(200).send('OK');
  const totalPrice = parseFloat(req.body.total_price || 0);
  const customerId = req.body.customer?.admin_graphql_api_id;
  if (totalPrice >= 250 && customerId) {
    pendingApprovals.unshift({ id: crypto.randomUUID(), type: 'TAG_CUSTOMER', summary: `High-Value Order ($${totalPrice}) — Tag Customer VIP?`, payload: { customerId, tags: ['VIP', 'High-Value'] } });
  }
});

app.post('/webhooks/inventory-update', verifyShopifyWebhook, (req, res) => res.status(200).send('OK'));
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`Shopify Bot running on port ${PORT}`));
