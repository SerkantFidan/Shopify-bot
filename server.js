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
