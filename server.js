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
app.use(express.json({ limit: '2mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

const ai = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;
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
  return { title: cleanTitle, sku: formattedSku || sku, masterSku };
}

function decodeHtml(str = '') {
  return str.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
}

async function scrapeHafelePage(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
      }
    });
    clearTimeout(timer);
    if (!res.ok) return {};
    const html = await res.text();

    let title = '', subtitle = '', price = '', sku = '';
    const images = new Set();

    // 1. Parse JSON-LD Product Schema if present
    const ldMatches = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    for (const m of ldMatches) {
      try {
        const parsed = JSON.parse(m[1].trim());
        const items = Array.isArray(parsed) ? parsed : (parsed['@graph'] || [parsed]);
        for (const obj of items) {
          if (obj['@type'] === 'Product') {
            if (obj.name) title = decodeHtml(obj.name);
            if (obj.description) subtitle = decodeHtml(obj.description);
            if (obj.sku) sku = decodeHtml(String(obj.sku));
            if (obj.image) {
              const imgs = Array.isArray(obj.image) ? obj.image : [obj.image];
              imgs.forEach(img => {
                const u = typeof img === 'string' ? img : img?.url;
                if (u && u.startsWith('http')) images.add(u);
              });
            }
            const offer = Array.isArray(obj.offers) ? obj.offers[0] : obj.offers;
            if (offer?.price) price = String(offer.price);
          }
        }
      } catch {}
    }

    // 2. Fallback HTML extractions (H1, subtitle, price, gallery images)
    if (!title) {
      const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, '');
      const ogTitle = html.match(/property=["']og:title["'][^>]*content=["']([^"']+)["']/i)?.[1];
      title = decodeHtml((h1 || ogTitle || '').replace(/\s*\|\s*HÄFELE.*$/i, ''));
    }
    if (!subtitle) {
      const ogDesc = html.match(/property=["']og:description["'][^>]*content=["']([^"']+)["']/i)?.[1]
        || html.match(/name=["']description["'][^>]*content=["']([^"']+)["']/i)?.[1];
      if (ogDesc) subtitle = decodeHtml(ogDesc);
    }
    if (!price) {
      const priceMatch = html.match(/"price"\s*:\s*"?(\d+(?:\.\d{1,2})?)"?/i)
        || html.match(/\$\s*(\d{1,4}(?:,\d{3})*\.\d{2})/);
      if (priceMatch) price = priceMatch[1].replace(/,/g, '');
    }
    const ogImg = html.match(/property=["']og:image["'][^>]*content=["']([^"']+)["']/i)?.[1];
    if (ogImg && ogImg.startsWith('http')) images.add(ogImg);

    const hafeleImgs = html.match(/https:\/\/images\.hafele\.com\/[^"'\s)]+\.(?:jpg|jpeg|png|webp)/gi) || [];
    hafeleImgs.forEach(u => {
      if (!/logo|icon|flag|badge|sprite/i.test(u)) images.add(u);
    });

    return { title, subtitle, price, sku, images: [...images].slice(0, 8) };
  } catch {
    return {};
  }
}

async function generateBatchDescriptions(items) {
  if (!ai || !items.length) return {};
  try {
    const promptList = items.map((it, idx) => `${idx}: Title="${it.title}" | SKU="${it.sku}" | Specs="${it.subtitle}"`).join('\n');
    const res = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: `Generate clean, professional Shopify HTML product descriptions (<p>, <ul>, <li> tags only) for KCA Depot for each Häfele item below. Keep exact specs and SKU accurate; do not invent dimensions or prices. Return ONLY valid JSON mapping index string ("0", "1", ...) to HTML string.\n\n${promptList}`
    });
    const cleaned = res.text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    return JSON.parse(cleaned);
  } catch {
    return {};
  }
}

async function createShopifyProductFromPayload(payload) {
  const pRes = await shopifyGraphQL(
    `mutation createProd($input: ProductInput!) { productCreate(input: $input) { product { id variants(first: 1) { edges { node { id } } } } userErrors { field message } } }`,
    { input: { title: payload.title, descriptionHtml: payload.descriptionHtml, status: payload.status || 'DRAFT', vendor: payload.vendor || 'Häfele' } }
  );
  const prod = pRes.productCreate.product;
  if (!prod) throw new Error(JSON.stringify(pRes.productCreate.userErrors));

  const variantId = prod.variants.edges[0]?.node?.id;
  if (variantId) {
    const variantInput = { id: variantId, price: String(payload.price || '0.00'), inventoryPolicy: 'CONTINUE' };
    if (payload.sku) variantInput.inventoryItem = { sku: payload.sku };
    await shopifyGraphQL(`mutation updateVar($productId: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { message } } }`, { productId: prod.id, variants: [variantInput] });
  }

  const imageList = Array.isArray(payload.images) && payload.images.length ? payload.images : (payload.imageUrl ? [payload.imageUrl] : []);
  if (imageList.length) {
    const media = imageList.map(url => ({ originalSource: url, mediaContentType: 'IMAGE', alt: payload.title }));
    await shopifyGraphQL(`mutation addMedia($productId: ID!, $media: [CreateMediaInput!]!) { productCreateMedia(productId: $productId, media: $media) { mediaUserErrors { message } } }`, { productId: prod.id, media }).catch(() => {});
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

    const scrapedItems = [];
    for (const line of rawLines) {
      const [urlPart, customPrice] = line.split('|').map(s => s.trim());
      if (!urlPart.startsWith('http')) continue;
      const parsed = parseHafeleUrl(urlPart);
      const page = await scrapeHafelePage(urlPart);
      const sku = page.sku || parsed.sku || parsed.masterSku || '';
      const baseTitle = page.title || parsed.title;
      const finalTitle = sku && !baseTitle.includes(sku) ? `${baseTitle} (${sku})` : baseTitle;
      const rawPrice = customPrice || page.price || '0.00';
      const price = !isNaN(parseFloat(rawPrice)) ? parseFloat(rawPrice).toFixed(2) : '0.00';

      scrapedItems.push({
        title: finalTitle,
        subtitle: page.subtitle || baseTitle,
        sku,
        price,
        images: page.images || [],
        collectionTitle,
        status
      });
    }

    const aiDescriptions = await generateBatchDescriptions(scrapedItems);

    scrapedItems.forEach((it, idx) => {
      const fallbackHtml = `<p>${it.subtitle}</p><ul><li><strong>Brand:</strong> Häfele</li>${it.sku ? `<li><strong>Item No.:</strong> ${it.sku}</li>` : ''}</ul>`;
      const descriptionHtml = aiDescriptions[String(idx)] || fallbackHtml;
      pendingApprovals.unshift({
        id: crypto.randomUUID(),
        type: 'CREATE_PRODUCT',
        summary: `[${it.status}] ${it.title} — $${it.price} | ${it.images.length} photo(s) [Collection: ${it.collectionTitle}]`,
        payload: {
          title: it.title,
          price: it.price,
          sku: it.sku,
          vendor: 'Häfele',
          collectionTitle: it.collectionTitle,
          descriptionHtml,
          images: it.images,
          status: it.status
        }
      });
    });

    res.json({ success: true, count: scrapedItems.length });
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
