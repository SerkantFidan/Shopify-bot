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

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  'Accept': 'application/json, text/html, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': 'https://www.hafele.com/us/en/'
};

async function fetchHafeleApiData(skuCandidate) {
  if (!skuCandidate) return null;
  const endpoints = [
    `https://www.hafele.com/INTERSHOP/rest/WFS/Haefele-HAC-Site/-/products/${encodeURIComponent(skuCandidate)}`,
    `https://www.hafele.com/INTERSHOP/rest/WFS/Haefele-HAC-Site/en_US/products/${encodeURIComponent(skuCandidate)}`
  ];
  for (const ep of endpoints) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      const res = await fetch(ep, { signal: controller.signal, headers: { ...BROWSER_HEADERS, 'Accept': 'application/json' } });
      clearTimeout(timer);
      if (!res.ok) continue;
      const data = await res.json();
      if (!data || !data.sku) continue;

      const title = data.productName || data.name || '';
      const shortDesc = data.shortDescription || data.longDescription || '';
      const rawPrice = data.salePrice?.value ?? data.listPrice?.value ?? data.price?.value ?? data.prices?.[0]?.value ?? '';
      const price = rawPrice !== '' && !isNaN(parseFloat(rawPrice)) ? parseFloat(rawPrice).toFixed(2) : '';

      const attrs = Array.isArray(data.attributes)
        ? data.attributes
            .filter(a => a?.name && a?.value && !/^(internal|erp|sap|id)/i.test(a.name))
            .slice(0, 12)
            .map(a => `${a.name}: ${Array.isArray(a.value) ? a.value.join(', ') : a.value}`)
        : [];

      const images = [];
      if (Array.isArray(data.images)) {
        for (const img of data.images) {
          const effective = img?.effectiveUrl || img?.url || '';
          if (effective) {
            images.push(effective.startsWith('http') ? effective : `https://www.hafele.com${effective}`);
          }
        }
      }
      return { title, shortDesc, price, attrs, images, sku: data.sku };
    } catch {}
  }
  return null;
}

async function fetchHafeleHtmlFallback(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const res = await fetch(url, { signal: controller.signal, headers: BROWSER_HEADERS });
    clearTimeout(timer);
    if (!res.ok) return {};
    const html = await res.text();
    const title = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, '').trim()
      || html.match(/property=["']og:title["'][^>]*content=["']([^"']+)["']/i)?.[1]?.replace(/\s*\|\s*HÄFELE.*$/i, '').trim() || '';
    const desc = html.match(/property=["']og:description["'][^>]*content=["']([^"']+)["']/i)?.[1]
      || html.match(/name=["']description["'][^>]*content=["']([^"']+)["']/i)?.[1] || '';
    const priceMatch = html.match(/"(?:salePrice|listPrice|price)"\s*:\s*\{?\s*"?value"?\s*:?\s*"?(\d+(?:\.\d{1,2})?)"?/i)
      || html.match(/\$\s*(\d{1,4}(?:,\d{3})*\.\d{2})/);
    const price = priceMatch ? priceMatch[1].replace(/,/g, '') : '';
    const imgs = [...new Set((html.match(/https:\/\/images\.hafele\.com\/[^"'\s)]+/gi) || []).filter(u => !/logo|icon|flag|sprite/i.test(u)))];
    return { title, shortDesc: desc, price, images: imgs.slice(0, 6) };
  } catch { return {}; }
}

async function findDirectHafeleCdnImages(rawSku, masterSku) {
  const candidates = [];
  const clean8 = /^\d{8}$/.test(rawSku) ? rawSku : '';
  if (clean8) {
    for (let i = 0; i < 4; i++) {
      candidates.push(`https://images.hafele.com/is/image/hafele/${clean8}_${i}?wid=1000&hei=1000&fmt=jpg`);
      candidates.push(`https://images.hafele.com/is/image/hafele/1_${clean8}_${i}?wid=1000&hei=1000&fmt=jpg`);
    }
  }
  if (masterSku) {
    candidates.push(`https://images.hafele.com/is/image/hafele/${masterSku}_0?wid=1000&hei=1000&fmt=jpg`);
  }
  const valid = [];
  for (const imgUrl of candidates) {
    try {
      const r = await fetch(imgUrl, { method: 'HEAD', headers: BROWSER_HEADERS });
      const ct = r.headers.get('content-type') || '';
      const len = parseInt(r.headers.get('content-length') || '0', 10);
      if (r.ok && ct.startsWith('image/') && len > 2500) valid.push(imgUrl);
    } catch {}
  }
  return [...new Set(valid)].slice(0, 6);
}

async function resolveHafeleProductAuto(url, customPrice) {
  const parsed = parseHafeleUrl(url);
  // 1. Try Intershop REST JSON with raw 8-digit SKU, formatted SKU, or MasterSKU
  let apiData = await fetchHafeleApiData(parsed.rawSku);
  if (!apiData && parsed.sku !== parsed.rawSku) apiData = await fetchHafeleApiData(parsed.sku);
  if (!apiData && parsed.masterSku && parsed.masterSku !== parsed.rawSku) apiData = await fetchHafeleApiData(parsed.masterSku);

  // 2. Fallback to HTML parsing if REST endpoint didn't return data
  const htmlData = (!apiData || !apiData.price) ? await fetchHafeleHtmlFallback(url) : {};

  const sku = parsed.sku || apiData?.sku || parsed.masterSku || '';
  const baseTitle = apiData?.title || htmlData.title || parsed.title;
  const title = sku && !baseTitle.includes(sku) ? `${baseTitle} (${sku})` : baseTitle;
  const rawPrice = customPrice || apiData?.price || htmlData.price || '0.00';
  const price = !isNaN(parseFloat(rawPrice)) ? parseFloat(rawPrice).toFixed(2) : '0.00';
  const shortDesc = apiData?.shortDesc || htmlData.shortDesc || baseTitle;
  const attrs = apiData?.attrs || [];

  let images = [...new Set([...(apiData?.images || []), ...(htmlData.images || [])])].slice(0, 6);
  if (!images.length) {
    images = await findDirectHafeleCdnImages(parsed.rawSku, parsed.masterSku);
  }

  return { title, sku, price, shortDesc, attrs, images };
}

async function uploadImageBufferToShopify(imageUrl, filename) {
  const imgRes = await fetch(imageUrl, { headers: BROWSER_HEADERS });
  if (!imgRes.ok) return null;
  const buffer = Buffer.from(await imgRes.arrayBuffer());
  if (buffer.length < 1000) return null;
  const mimeType = imgRes.headers.get('content-type') || 'image/jpeg';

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

    const resolvedItems = [];
    for (const line of rawLines) {
      const [urlPart, customPrice] = line.split('|').map(s => s.trim());
      if (!urlPart.startsWith('http')) continue;
      const itemData = await resolveHafeleProductAuto(urlPart, customPrice);
      resolvedItems.push(itemData);
    }

    // Single batch Gemini call for all items so it never hits the 15/min free-tier quota
    let aiMap = {};
    if (ai && resolvedItems.length) {
      try {
        const promptLines = resolvedItems.map((it, i) => `${i}: Title="${it.title}" | SKU="${it.sku}" | Details="${it.shortDesc}" | Specs="${it.attrs.join('; ')}"`).join('\n');
        const aiRes = await ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: `Write clean Shopify HTML product descriptions (<p>, <ul>, <li> tags only) for KCA Depot for each Häfele item below using the exact details and specs given. Return ONLY valid JSON mapping index ("0", "1", ...) to HTML string:\n${promptLines}`
        });
        const m = (aiRes.text || '').match(/\{[\s\S]*\}/);
        if (m) aiMap = JSON.parse(m[0]);
      } catch {}
    }

    for (let i = 0; i < resolvedItems.length; i++) {
      const it = resolvedItems[i];
      const fallbackBullets = [
        `<li><strong>Brand:</strong> Häfele</li>`,
        it.sku ? `<li><strong>Item No.:</strong> ${it.sku}</li>` : '',
        ...it.attrs.map(a => `<li>${a}</li>`)
      ].filter(Boolean).join('');
      const descriptionHtml = aiMap[String(i)] || `<p>${it.shortDesc}</p><ul>${fallbackBullets}</ul>`;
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

    res.json({ success: true, count: resolvedItems.length });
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
