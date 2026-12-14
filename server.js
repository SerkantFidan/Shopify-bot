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
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

const ai = new GoogleGenAI();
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
    const { title, price, collectionTitle, features, status } = req.body;
    const aiRes = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: `Write an SEO HTML product description for "${title}". Details: ${features}. Use <p>, <ul>, <li> tags only.`,
    });
    const item = {
      id: crypto.randomUUID(),
      type: 'CREATE_PRODUCT',
      summary: `New Product: ${title} ($${price}) ${collectionTitle ? `[Collection: ${collectionTitle}]` : ''}`,
      payload: { title, price: String(price), collectionTitle, descriptionHtml: aiRes.text.trim(), status: status || 'DRAFT' }
    };
    pendingApprovals.unshift(item);
    res.json({ success: true, item });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/approvals', requireAdmin, (req, res) => res.json({ items: pendingApprovals }));

app.post('/api/approvals/:id/approve', requireAdmin, async (req, res) => {
  const idx = pendingApprovals.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const item = pendingApprovals[idx];
  try {
    if (item.type === 'CREATE_PRODUCT') {
      const pRes = await shopifyGraphQL(
        `mutation createProd($input: ProductInput!) { productCreate(input: $input) { product { id title } userErrors { field message } } }`,
        { input: { title: item.payload.title, descriptionHtml: item.payload.descriptionHtml, status: item.payload.status } }
      );
      const prodId = pRes.productCreate.product?.id;
      if (prodId && item.payload.collectionTitle) {
        await shopifyGraphQL(
          `mutation createCol($input: CollectionInput!) { collectionCreate(input: $input) { collection { id } userErrors { field message } } }`,
          { input: { title: item.payload.collectionTitle, products: [prodId] } }
        );
      }
    } else if (item.type === 'TAG_CUSTOMER') {
      await shopifyGraphQL(
        `mutation addTags($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }`,
        { id: item.payload.customerId, tags: item.payload.tags }
      );
    }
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
    const { message } = req.body;
    const catalogData = await shopifyGraphQL(`{ products(first: 15, query: "status:ACTIVE") { edges { node { title priceRangeV2 { minVariantPrice { amount currencyCode } } totalInventory } } } }`);
    const productsContext = catalogData.products.edges.map(({ node }) => `- ${node.title}: ${node.priceRangeV2.minVariantPrice.amount} ${node.priceRangeV2.minVariantPrice.currencyCode} (Stock: ${node.totalInventory})`).join('\n');
    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: message,
      config: { systemInstruction: `You are a helpful Shopify store assistant for KCA Depot. Use ONLY this catalog:\n${productsContext}` }
    });
    res.json({ reply: response.text });
  } catch (err) { res.status(500).json({ error: 'Assistant unavailable' }); }
});

app.post('/webhooks/orders-create', verifyShopifyWebhook, (req, res) => {
  res.status(200).send('OK');
  const totalPrice = parseFloat(req.body.total_price || 0);
  const customerId = req.body.customer?.admin_graphql_api_id;
  if (totalPrice >= 250 && customerId) {
    pendingApprovals.unshift({
      id: crypto.randomUUID(),
      type: 'TAG_CUSTOMER',
      summary: `High-Value Order ($${totalPrice}) — Tag Customer VIP?`,
      payload: { customerId, tags: ['VIP', 'High-Value'] }
    });
  }
});

app.post('/webhooks/inventory-update', verifyShopifyWebhook, (req, res) => res.status(200).send('OK'));
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Shopify Bot running on port ${PORT}`));
