import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import cron from 'node-cron';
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
const API_VERSION = '2026-01';

let cachedToken = null;
let tokenExpiresAt = 0;

async function getAdminToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
  const res = await fetch(`https://${SHOP}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    }),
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

function verifyShopifyWebhook(req, res, next) {
  const hmac = req.get('X-Shopify-Hmac-Sha256');
  const hash = crypto.createHmac('sha256', process.env.SHOPIFY_WEBHOOK_SECRET || '').update(req.rawBody, 'utf8').digest('base64');
  if (hash !== hmac) return res.status(401).send('Invalid signature');
  next();
}

app.post('/api/content/optimize-product', async (req, res) => {
  try {
    const { productId, title, features } = req.body;
    const aiRes = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: `Write an SEO HTML product description for "${title}". Features: ${features}. Use <p>, <ul>, <li> tags only.`,
    });
    const mutation = `mutation updateProduct($input: ProductInput!) { productUpdate(input: $input) { product { id title } userErrors { field message } } }`;
    const result = await shopifyGraphQL(mutation, { input: { id: productId, descriptionHtml: aiRes.text.trim() } });
    res.json({ success: true, result });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

async function runStoreHealthCheck() {
  if (!SHOP) return;
  const storeUrl = `https://${SHOP}`;
  const alertUrl = process.env.ALERT_WEBHOOK_URL;
  const start = Date.now();
  try {
    const res = await fetch(storeUrl);
    const latency = Date.now() - start;
    if (!res.ok || latency > 3500) {
      const msg = `Storefront Alert: ${storeUrl} returned ${res.status} in ${latency}ms.`;
      if (alertUrl) await fetch(alertUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: msg }) });
    }
  } catch (err) {
    if (alertUrl) await fetch(alertUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: `Storefront unreachable: ${err.message}` }) });
  }
}
cron.schedule('*/15 * * * *', runStoreHealthCheck);

app.post('/api/chat', async (req, res) => {
  try {
    const { message, email } = req.body;
    const catalogData = await shopifyGraphQL(`{ products(first: 15, query: "status:ACTIVE") { edges { node { title priceRangeV2 { minVariantPrice { amount currencyCode } } totalInventory } } } }`);
    const productsContext = catalogData.products.edges.map(({ node }) => `- ${node.title}: ${node.priceRangeV2.minVariantPrice.amount} ${node.priceRangeV2.minVariantPrice.currencyCode} (Stock: ${node.totalInventory})`).join('\n');
    if (email) console.log(`[Lead] ${email}: ${message}`);
    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: message,
      config: { systemInstruction: `You are a helpful Shopify store assistant. Use ONLY this catalog:\n${productsContext}` }
    });
    res.json({ reply: response.text });
  } catch (err) { res.status(500).json({ error: 'Assistant unavailable' }); }
});

app.post('/webhooks/orders-create', verifyShopifyWebhook, async (req, res) => {
  res.status(200).send('OK');
  const totalPrice = parseFloat(req.body.total_price || 0);
  const customerId = req.body.customer?.admin_graphql_api_id;
  if (totalPrice >= 250 && customerId) {
    await shopifyGraphQL(`mutation addTags($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }`, { id: customerId, tags: ['VIP', 'High-Value'] });
  }
});

app.post('/webhooks/inventory-update', verifyShopifyWebhook, async (req, res) => {
  res.status(200).send('OK');
  if (req.body.available !== null && req.body.available <= 5) {
    console.log(`[Ops] Low stock: Item ${req.body.inventory_item_id} has ${req.body.available} left.`);
  }
});

app.get('/health', (req, res) => res.status(200).json({ status: 'ok', uptime: Math.floor(process.uptime()) }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Shopify Bot running on port ${PORT}`));
