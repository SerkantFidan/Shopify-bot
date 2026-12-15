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

async function generateHtmlDesc(title, details) {
  if (!ai) return `<p>${title}</p><ul><li>${details || 'Genuine Häfele cabinet hardware'}</li></ul>`;
  const res = await ai.models.generateContent({
    model: 'gemini-3.5-flash-lite',
    contents: `Write a clean HTML product description for KCA Depot for "${title}". Details: ${details}. Use <p>, <ul>, <li> tags only.`
  });
  return res.text.trim();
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
  return { title: formattedSku ? `${cleanTitle} (${formattedSku})` : cleanTitle, sku: formattedSku || sku, masterSku };
}

async function fetchPageMetadata(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'text/html' } });
    clearTimeout(timer);
    if (!res.ok) return {};
    const html = await res.text();
    const ogTitle = html.match(/property=["']og:title["'][^>]*content=["']([^"']+)["']/i)?.[1] || html.match(/content=["']([^"']+)["'][^>]*property=["']og:title["']/i)?.[1];
    const ogDesc = html.match(/property=["']og:description["'][^>]*content=["']([^"']+)["']/i)?.[1] || html.match(/name=["']description["'][^>]*content=["']([^"']+)["']/i)?.[1];
    const ogImage = html.match(/property=["']og:image["'][^>]*content=["']([^"']+)["']/i)?.[1] || html.match(/content=["']([^"']+)["'][^>]*property=["']og:image["']/i)?.[1];
    return { ogTitle: ogTitle ? ogTitle.replace(/\s*\|\s*HÄFELE.*$/i, '').trim() : '', ogDesc: ogDesc ? ogDesc.trim() : '', ogImage: ogImage && ogImage.startsWith('http') ? ogImage.trim() : '' };
  } catch { return {}; }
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
  if (payload.imageUrl) {
    await shopifyGraphQL(`mutation addMedia($productId: ID!, $media: [CreateMediaInput!]!) { productCreateMedia(productId: $productId, media: $media) { mediaUserErrors { message } } }`, { productId: prod.id, media: [{ originalSource: payload.imageUrl, mediaContentType: 'IMAGE', alt: payload.title }] }).catch(() => {});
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

app.post('/api/drafts/product', requireAdmin, async (req, res) => {
  try {
    const { title, price, collectionTitle, features, status, sku, vendor } = req.body;
    const descriptionHtml = await generateHtmlDesc(title, features);
    const item = { id: crypto.randomUUID(), type: 'CREATE_PRODUCT', summary: `New Product: ${title} ($${price || '0.00'}) ${collectionTitle ? `[Collection: ${collectionTitle}]` : ''}`, payload: { title, price: String(price || '0.00'), sku: sku || '', vendor: vendor || 'Häfele', collectionTitle, descriptionHtml, status: status || 'DRAFT' } };
    pendingApprovals.unshift(item);
    res.json({ success: true, item });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/drafts/bulk-urls', requireAdmin, async (req, res) => {
  try {
    const { lines, collectionTitle = 'Hafele', status = 'DRAFT' } = req.body;
    const rawLines = String(lines || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!rawLines.length) return res.status(400).json({ error: 'Paste at least one URL.' });
    const createdItems = [];
    for (const line of rawLines) {
      const [urlPart, pricePart] = line.split('|').map(s => s.trim());
      if (!urlPart.startsWith('http')) continue;
      const parsed = parseHafeleUrl(urlPart);
      const meta = await fetchPageMetadata(urlPart);
      const finalTitle = meta.ogTitle ? (parsed.sku && !meta.ogTitle.includes(parsed.sku) ? `${meta.ogTitle} (${parsed.sku})` : meta.ogTitle) : parsed.title;
      const price = pricePart && !isNaN(parseFloat(pricePart)) ? parseFloat(pricePart).toFixed(2) : '0.00';
      const descriptionHtml = await generateHtmlDesc(finalTitle, `Brand: Häfele. SKU: ${parsed.sku || parsed.masterSku || 'N/A'}. ${meta.ogDesc || parsed.title}`);
      const item = { id: crypto.randomUUID(), type: 'CREATE_PRODUCT', summary: `[${status}] ${finalTitle} — $${price} [Collection: ${collectionTitle}]${meta.ogImage ? ' 🖼️' : ''}`, payload: { title: finalTitle, price, sku: parsed.sku || parsed.masterSku || '', vendor: 'Häfele', collectionTitle, descriptionHtml, imageUrl: meta.ogImage || '', status } };
      pendingApprovals.unshift(item);
      createdItems.push(item);
    }
    res.json({ success: true, count: createdItems.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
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
    if (!ai) return res.json({ reply: 'Assistant is offline (missing GEMINI_API_KEY).' });
    const { message } = req.body;
    const catalogData = await shopifyGraphQL(`{ products(first: 15, query: "status:ACTIVE") { edges { node { title priceRangeV2 { minVariantPrice { amount currencyCode } } totalInventory } } } }`);
    const productsContext = catalogData.products.edges.map(({ node }) => `- ${node.title}: ${node.priceRangeV2.minVariantPrice.amount} ${node.priceRangeV2.minVariantPrice.currencyCode} (Stock: ${node.totalInventory})`).join('\n');
    const response = await ai.models.generateContent({ model: 'gemini-3.5-flash-lite', contents: message, config: { systemInstruction: `You are a helpful Shopify store assistant for KCA Depot. Use ONLY this catalog:\n${productsContext}` } });
    res.json({ reply: response.text });
  } catch (err) { res.status(500).json({ error: 'Assistant unavailable' }); }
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
