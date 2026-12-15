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
  return { title: cleanTitle, sku: formattedSku || sku, rawSku: sku, masterSku };
}

async function resolveHafeleProductWithSearch(url, parsed, customPrice) {
  const fallback = {
    title: parsed.sku ? `${parsed.title} (${parsed.sku})` : parsed.title,
    sku: parsed.sku || parsed.masterSku || '',
    price: customPrice && !isNaN(parseFloat(customPrice)) ? parseFloat(customPrice).toFixed(2) : '0.00',
    descriptionHtml: `<p>${parsed.title}</p><ul><li><strong>Brand:</strong> Häfele</li>${parsed.sku ? `<li><strong>Item No.:</strong> ${parsed.sku}</li>` : ''}</ul>`,
    images: []
  };
  if (!ai) return fallback;

  try {
    const res = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: `Look up the official Häfele USA product details for:
URL: ${url}
Product Name Hint: ${parsed.title}
Häfele Item/Article Number: ${parsed.sku || parsed.masterSku}

Find:
1. Exact official Häfele product title (include article number in parentheses if helpful, e.g. "Häfele Waste Bin Pull-Out, Matrix, Double (503.15.224)").
2. Official Häfele US Suggested Retail Price / MSRP in USD (number only, e.g. 370.00).
3. Exact article number / SKU (e.g. 503.15.224).
4. Detailed, accurate HTML product description (<p>, <ul>, <li> tags only) including finish, capacity, cabinet opening dimensions, load capacity, mounting type, and what is included.
5. Direct public product image URLs (https://... ending in .jpg, .jpeg, .png, or .webp) showing this exact Häfele product.

Return ONLY valid JSON with keys: "title", "sku", "msrp", "descriptionHtml", "images" (array of image URL strings).`,
      config: {
        tools: [{ googleSearch: {} }]
      }
    });

    const rawText = res.text || '';
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return fallback;
    const data = JSON.parse(jsonMatch[0]);

    const finalSku = String(data.sku || parsed.sku || parsed.masterSku || '').trim();
    const baseTitle = String(data.title || parsed.title).trim();
    const finalTitle = finalSku && !baseTitle.includes(finalSku) ? `${baseTitle} (${finalSku})` : baseTitle;
    const chosenPrice = customPrice || String(data.msrp || '').replace(/[^0-9.]/g, '');
    const price = chosenPrice && !isNaN(parseFloat(chosenPrice)) ? parseFloat(chosenPrice).toFixed(2) : '0.00';

    const validImages = (Array.isArray(data.images) ? data.images : [])
      .filter(u => typeof u === 'string' && /^
