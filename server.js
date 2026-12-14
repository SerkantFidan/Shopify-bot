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

async function publishToAllChannels(resourceId) {
  const pubData = await shopifyGraphQL(`{ publications(first: 10) { edges { node { id } } } }`);
  const input = pubData.publications.edges.map(({ node }) => ({ publicationId: node.id }));
  if (input.length) {
    await shopifyGraphQL(
      `mutation pub($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { message } } }`,
      { id: resourceId, input }
    );
  }
}

async function findOrCreateCollection(title, productId) {
  const search = await shopifyGraphQL(
    `query findCol($q: String!) { collections(first: 5, query: $q) { edges { node { id title } } } }`,
    { q: `title:'${title.replace(/'/g, "\\'")}'` }
  );
  const existing = search.collections.edges.find(({ node }) => node.title.toLowerCase() === title.trim().toLowerCase())?.node;
  if (existing) {
    await shopifyGraphQL(
      `mutation addProd($id: ID!, $productIds: [ID!]!) { collectionAddProducts(id: $id, productIds: $productIds) { userErrors { message } } }`,
      { id: existing.id, productIds: [productId] }
    );
    return existing.id;
  }
  const created = await shopifyGraphQL(
    `mutation createCol($input: CollectionInput!) { collectionCreate(input: $input) { collection { id } userErrors { message } } }`,
    { input: { title: title.trim(), products: [productId] } }
  );
  const colId = created.collectionCreate.collection?.id;
  if (colId) await publishToAllChannels(colId).catch(() => {});
  return colId;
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
