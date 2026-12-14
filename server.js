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

// Draft a new product + optional collection (waits for your approval)
app.post('/api/drafts/product', requireAdmin, async (req, res) => {
  try {
    const { title, price, collectionTitle, features, status } = req.body;
    const aiRes = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: `Write an SEO HTML product description for "${title}". Details: ${features}. Use <p>, <ul>, <li> tags only.`,
    });
    const item = {
      id: crypto.randomUUID(),
      type: 'CREATE_PRODUCT',
      createdAt: new Date().toISOString(),
      summary: `New Product: ${title} ($${price})${collectionTitle ? `[Collection: ${collectionTitle}]` : ''}`,
      payload: { title, price: String(price), collectionTitle, descriptionHtml: aiRes.text.trim(), status: status || 'DRAFT' }
    };
    pendingApprovals.unshift(item);
    res.json({ success: true, item });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Draft SEO update for existing product (waits for your approval)
app.post('/api/content/optimize-product', requireAdmin, async (req, res) => {
  try {
    const { productId, title, features } = req.body;
    const aiRes = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: `Write an SEO HTML product description for "${title}". Features: ${features}. Use <p>, <ul>, <li> tags only.`,
    });
    const item = {
      id: crypto.randomUUID(),
      type: 'UPDATE_PRODUCT',
      createdAt: new Date().toISOString(),
      summary: `SEO Update for: ${title}`,
      payload: { productId, title, descriptionHtml: aiRes.text.trim() }
    };
    pendingApprovals.unshift(item);
    res.json({ success: true, item });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// List, Approve, or Reject queued actions
app.get('/api/approvals', requireAdmin, (req, res) => res.json({ items: pendingApprovals }));

app.post('/api/approvals/:id/approve', requireAdmin, async (req, res) => {
  const idx = pendingApprovals.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const item = pendingApprovals[idx];
  try {
    if (item.type === 'CREATE_PRODUCT') {
      const pRes = await shopifyGraphQL(
        `mutation createProd($input: ProductInput!) { productCreate(input:$input) { product { id title } userErrors { field message } } }`,
        { input: { title: item.payload.title, descriptionHtml: item.payload.descriptionHtml, status: item.payload.status } }
      );
      const prodId = pRes.productCreate.product?.id;
      if (prodId && item.payload.collectionTitle) {
        await shopifyGraphQL(
          `mutation createCol($input: CollectionInput!) { collectionCreate(input:$input) { collection { id } userErrors { field message } } }`,
          { input: { title: item.payload.collectionTitle, products: [prodId] } }
        );
      }
    } else if (item.type === 'UPDATE_PRODUCT') {
      await shopifyGraphQL(
        `mutation updateProduct($input: ProductInput!) { productUpdate(input:$input) { product { id } userErrors { field message } } }`,
        { input: { id: item.payload.productId, descriptionHtml: item.payload.descriptionHtml } }
      );
    } else if (item.type === 'TAG_CUSTOMER') {
      await shopifyGraphQL(
        `mutation addTags($id: ID!,$tags: [String!]!) { tagsAdd(id: $id, tags:$tags) { userErrors { field message } } }`,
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

// Password-protected Approval & Product Builder UI
app.get('/admin', (req, res) => {
  res.send(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>KCA Depot Bot Control</title>
  <style>body{font-family:sans-serif;max-width:720px;margin:24px auto;padding:0 16px;background:#f8f9fa;color:#111}
  .card{background:#fff;padding:16px;border-radius:10px;border:1px solid #ddd;margin-bottom:16px}
  input,textarea,select{width:100%;padding:10px;margin:6px 0 12px;border:1px solid #ccc;border-radius:6px;box-sizing:border-box}
  button{background:#111;color:#fff;border:none;padding:10px 16px;border-radius:6px;cursor:pointer;font-weight:600}
  button.ok{background:#15803d}button.no{background:#b91c1c;margin-left:8px}</style></head><body>
  <h2>KCA Depot — Approval & Product Control</h2>
  <div class="card"><label>Admin Password</label><input id="pw" type="password" placeholder="Enter ADMIN_PASSWORD">
  <button onclick="loadQueue()">Unlock & Refresh Queue</button></div>
  <div class="card"><h3>Draft New Product / Group</h3>
  <input id="title" placeholder="Product Title (e.g., Heavy Duty Glass
