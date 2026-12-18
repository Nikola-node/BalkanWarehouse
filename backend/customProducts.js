import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
export const CUSTOM_PRODUCT_IMAGES_DIR = path.join(DATA_DIR, 'custom-products');
const CUSTOM_PRODUCTS_FILE = path.join(DATA_DIR, 'custom-products.json');

fs.mkdirSync(CUSTOM_PRODUCT_IMAGES_DIR, { recursive: true });

// Products saved before the per-color sizes feature have `color.stockQty`
// instead of `color.sizes` - normalized here so old data keeps working
// instead of crashing every refresh (productCache.js assumes `sizes` always
// exists).
function migrateColor(color) {
  if (Array.isArray(color.sizes)) return color;
  const { stockQty, ...rest } = color;
  return { ...rest, sizes: [{ id: 'default', label: '', stockQty: stockQty || 0 }] };
}

function migrateProduct(product) {
  return {
    ...product,
    hasSizes: !!product.hasSizes,
    colors: (product.colors || []).map(migrateColor),
  };
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(CUSTOM_PRODUCTS_FILE, 'utf-8'));
    return raw.map(migrateProduct);
  } catch {
    return [];
  }
}

let cachedProducts = load();

function persist() {
  fs.writeFileSync(CUSTOM_PRODUCTS_FILE, JSON.stringify(cachedProducts, null, 2));
}

export function getCustomProducts() {
  return cachedProducts;
}

export function getCustomProduct(id) {
  return cachedProducts.find((p) => p.id === id) || null;
}

// `model` doubles as this product's heading and its /product/:model URL
// slug (same dual role Promobox's own Model field already plays for every
// other product), so it has to be unique among custom products - case
// insensitive, since two entries differing only by case would still look
// like the same product to a customer and would collide in the URL.
export function isModelTaken(model, excludeId = null) {
  const needle = model.trim().toLowerCase();
  return cachedProducts.some((p) => p.id !== excludeId && p.model.trim().toLowerCase() === needle);
}

export function addCustomProduct(product) {
  const entry = { id: `custom-${crypto.randomUUID()}`, createdAt: new Date().toISOString(), ...product };
  cachedProducts.push(entry);
  persist();
  return entry;
}

export function updateCustomProduct(id, updates) {
  const idx = cachedProducts.findIndex((p) => p.id === id);
  if (idx === -1) return null;
  cachedProducts[idx] = { ...cachedProducts[idx], ...updates };
  persist();
  return cachedProducts[idx];
}

export function removeCustomProduct(id) {
  cachedProducts = cachedProducts.filter((p) => p.id !== id);
  persist();
  return cachedProducts;
}
