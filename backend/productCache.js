import { getAllProducts, getColors, getModels, getProductStock, getShades } from './promobox.js';
import { classify, getNode, getTree, getUnmappedCombos, resetUnmappedCombos } from './categoryTree.js';
import { getCustomProducts } from './customProducts.js';

const LANGS = ['sr', 'en'];
const REFRESH_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

let cachedProducts = { sr: [], en: [] };
let cachedGroupedProducts = { sr: [], en: [] };
let cachedColors = { sr: [], en: [] };
let cachedShades = { sr: [], en: [] };
let cachedCategoryTree = [];
let cachedStockByProduct = new Map();
let lastRefreshedAt = null;

// Promobox-only data, set by refreshProducts() below and kept separate from
// the cached* state above - rebuildCatalog() folds locally-added custom
// products (see customProducts.js) into that cached* state on top of
// whatever's here, so a custom product survives every 10-minute Promobox
// refresh instead of being wiped by it, and adding/editing one can refresh
// the public catalog immediately without waiting for Promobox at all.
let promoboxProducts = { sr: [], en: [] };
let promoboxGroupedProducts = { sr: [], en: [] };
let promoboxShades = { sr: [], en: [] };
let promoboxStockByProduct = new Map();

// Prices are shown at Promobox's own original rate, no markup - this only
// ever strips Price2 (Promobox's internal/wholesale price), which must
// never be sent out.
export function stripWholesalePrice(product) {
  const { Price2, ...rest } = product;
  return rest;
}

// Promobox lists one row per size/color variant (SKU). Customers should see
// one card per real product, so we group all variants sharing the same
// Model into a single entry with a min-max price range, every color offered,
// and total stock across all of them. `modelInfo` maps a Model name to its
// image/description/GroupWeb data (from /api/Model), `stockByProduct` maps a
// SKU id to its total stock across warehouses (from /api/ProductStock), and
// `colorInfo` maps a color code to its display name and swatch hex (from
// /api/Color) - none of this lives on the /api/Product list itself.
function groupByModel(products, modelInfo, stockByProduct, colorInfo) {
  const groups = new Map();

  for (const p of products) {
    const key = p.Model || p.Name;
    const existing = groups.get(key);
    const stockQty = stockByProduct.get(p.Id) || 0;

    if (!existing) {
      const info = modelInfo.get(key);
      const group = {
        model: key,
        name: p.Name,
        code: info?.code || null,
        description: info?.description || null,
        minPrice: p.Price,
        maxPrice: p.Price,
        variantIds: [p.Id],
        image: info?.image || null,
        imageHover: info?.imageHover || null,
        stockQty,
        colorCodes: new Set(p.Color ? [p.Color] : []),
        // The commercial/retail package size (Promobox's `CommercialPackage`
        // field) - e.g. a mug sold individually is 1 even though it ships
        // in cartons of 36 (that's `Carton`, a separate field, shown as
        // "Karton" on the spec tab and used for logistics, not for this
        // filter). Kept as a set since, rarely, different color/size
        // variants of the same model have different commercial package sizes.
        packageSizes: new Set(p.CommercialPackage ? [p.CommercialPackage] : []),
        createdAt: p.Created,
      };
      group.categoryPath = classify({
        groupWeb1: info?.groupWeb1,
        groupWeb2: info?.groupWeb2,
        groupWeb3: info?.groupWeb3,
      });
      groups.set(key, group);
    } else {
      existing.minPrice = Math.min(existing.minPrice, p.Price);
      existing.maxPrice = Math.max(existing.maxPrice, p.Price);
      existing.variantIds.push(p.Id);
      existing.stockQty += stockQty;
      if (p.Color) existing.colorCodes.add(p.Color);
      if (p.CommercialPackage) existing.packageSizes.add(p.CommercialPackage);
      if (p.Created < existing.createdAt) existing.createdAt = p.Created;
    }
  }

  return Array.from(groups.values()).map((group) => {
    const { colorCodes, packageSizes, ...rest } = group;
    const colors = [...colorCodes]
      .map((code) => colorInfo.get(code))
      .filter(Boolean)
      .map((c) => ({ id: c.Id, name: c.Name, htmlColor: c.HtmlColor }));
    return { ...rest, colors, packageSizes: [...packageSizes].sort((a, b) => a - b), inStock: rest.stockQty > 0 };
  });
}

// Each grouped product carries a `categoryPath` from classify() - the id
// path (e.g. ['tekstil','majice','unisex-majice']) of the deepest tree node
// it could be matched to. This walks the static tree and attaches a product
// count to every node by counting products whose categoryPath starts with
// that node's own path - so a main category's count includes products only
// classified that shallowly, plus everything under its subcategories. Nodes
// with no products are dropped so the menu never shows a dead-end filter.
// Counts are language-independent (same products either way), so this is
// built once from the Serbian grouped list and carries both name/nameEn.
function buildCategoryTree(groupedProducts) {
  const counts = new Map();
  for (const p of groupedProducts) {
    for (let depth = 1; depth <= p.categoryPath.length; depth++) {
      const id = p.categoryPath.slice(0, depth).join('/');
      counts.set(id, (counts.get(id) || 0) + 1);
    }
  }

  function build(nodes) {
    return nodes
      .map((node) => {
        const children = node.children ? build(node.children) : undefined;
        return { id: node.id, name: node.name, nameEn: node.nameEn, count: counts.get(node.id) || 0, children };
      })
      .filter((node) => node.count > 0);
  }

  return build(getTree());
}

export function getProducts(lang = 'sr') {
  return cachedProducts[lang];
}

// Lets a search for "solja" find "šolja" - customers won't reliably type
// Serbian diacritics, so both sides are folded to plain ASCII before matching.
// A no-op for English text, which never has these characters anyway.
function normalize(str) {
  return str
    .toLowerCase()
    .replace(/š/g, 's')
    .replace(/đ/g, 'dj')
    .replace(/č/g, 'c')
    .replace(/ć/g, 'c')
    .replace(/ž/g, 'z');
}

const SORTERS = {
  date_desc: (a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0),
  date_asc: (a, b) => (a.createdAt > b.createdAt ? 1 : a.createdAt < b.createdAt ? -1 : 0),
  name_asc: (a, b) => a.name.localeCompare(b.name),
  name_desc: (a, b) => b.name.localeCompare(a.name),
  price_asc: (a, b) => a.minPrice - b.minPrice,
  price_desc: (a, b) => b.minPrice - a.minPrice,
  stock_asc: (a, b) => a.stockQty - b.stockQty,
  stock_desc: (a, b) => b.stockQty - a.stockQty,
};

function applyBaseFilters(products, { nodeId, q, minPrice, maxPrice, inStock, packageSize, excludeCustom } = {}) {
  if (excludeCustom) {
    products = products.filter((p) => !p.custom);
  }

  if (nodeId) {
    const nodePath = nodeId.split('/');
    products = products.filter((p) => nodePath.every((segment, i) => p.categoryPath[i] === segment));
  }

  if (q) {
    const needle = normalize(q.trim());
    products = products.filter((p) => normalize(p.name).includes(needle));
  }

  // A product has a price range (different variants can cost different
  // amounts), so it matches a min/max filter if that range overlaps the
  // filter's range at all - not just if its starting price falls inside it.
  if (minPrice != null) {
    products = products.filter((p) => p.maxPrice >= minPrice);
  }
  if (maxPrice != null) {
    products = products.filter((p) => p.minPrice <= maxPrice);
  }

  if (inStock) {
    products = products.filter((p) => p.inStock);
  }

  if (packageSize != null) {
    products = products.filter((p) => p.packageSizes.includes(packageSize));
  }

  return products;
}

export function getGroupedProducts({ lang = 'sr', nodeId, q, minPrice, maxPrice, inStock, packageSize, sort, excludeCustom } = {}) {
  const products = applyBaseFilters(cachedGroupedProducts[lang], { nodeId, q, minPrice, maxPrice, inStock, packageSize, excludeCustom });

  const sorter = SORTERS[sort] || SORTERS.date_desc;
  return [...products].sort(sorter);
}

export function getCategoryTree() {
  return cachedCategoryTree;
}

// Distinct package sizes (pieces per package) among the given products, each
// with how many of them carry it - lets the filter sidebar list every size a
// customer could actually pick from whatever's currently matching their
// other filters, the same way the count next to each category only makes
// sense scoped to what's actually being browsed.
function buildPackageSizeOptions(groupedProducts) {
  const counts = new Map();
  for (const p of groupedProducts) {
    for (const size of p.packageSizes) {
      counts.set(size, (counts.get(size) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([size, count]) => ({ size, count }))
    .sort((a, b) => a.size - b.size);
}

// Computed fresh per call rather than cached, scoped to whatever other
// filters (category, search, price, in-stock) are currently active - e.g.
// picking a category that only ever ships in boxes of 12+ should no longer
// show a global "1 pcs (61)" that then returns zero results when clicked.
// Cheap enough to recompute on every request at this catalog size (~1,500
// grouped products), so no caching needed. Package size itself is excluded
// from the filters applied here, same as a facet never filters by itself.
export function getPackageSizes({ lang = 'sr', nodeId, q, minPrice, maxPrice, inStock } = {}) {
  const products = applyBaseFilters(cachedGroupedProducts[lang], { nodeId, q, minPrice, maxPrice, inStock });
  return buildPackageSizeOptions(products);
}

// The newest products overall tend to cluster in whichever category
// Promobox last uploaded a batch to (e.g. a run of new pens), which makes a
// poor "what's new" homepage row. This instead takes the newest few products
// from each main category and interleaves them round-robin, so the row
// actually spans different kinds of products.
export function getDiverseNewest({ lang = 'sr', limit = 16 } = {}) {
  const mains = cachedCategoryTree;
  if (mains.length === 0) return [];

  const perCategory = Math.max(1, Math.ceil(limit / mains.length));
  const byCategory = mains.map((main) => {
    const products = applyBaseFilters(cachedGroupedProducts[lang], { nodeId: main.id, inStock: true, excludeCustom: true });
    return [...products].sort(SORTERS.date_desc).slice(0, perCategory);
  });

  const result = [];
  for (let i = 0; i < perCategory && result.length < limit; i++) {
    for (const list of byCategory) {
      if (list[i]) result.push(list[i]);
      if (result.length >= limit) break;
    }
  }
  return result;
}

function shuffled(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// Homepage "picked" rows: a fully random selection of in-stock products from
// the whole catalogue, split into rows. No categories are involved, and the
// selection is reshuffled on every request, so the rows change on every visit.
export function getRandomRows({ lang = 'sr', rows = 5, perRow = 15 } = {}) {
  const pool = shuffled(applyBaseFilters(cachedGroupedProducts[lang], { inStock: true, excludeCustom: true }));
  const result = [];
  for (let i = 0; i < rows; i++) {
    const items = pool.slice(i * perRow, (i + 1) * perRow);
    if (items.length === 0) break;
    result.push({ id: i, items });
  }
  return result;
}

// Small, ranked set of products for search-as-you-type suggestions - matches
// whose name starts with the typed text are shown before ones that merely
// contain it, so typing "sol" surfaces "Solja ..." before "Kesica za solju".
export function getSuggestions({ lang = 'sr', q, limit = 6 } = {}) {
  const needle = normalize((q || '').trim());
  if (!needle) return [];

  const matches = applyBaseFilters(cachedGroupedProducts[lang], { q });
  const ranked = [...matches].sort((a, b) => {
    const aStarts = normalize(a.name).startsWith(needle) ? 0 : 1;
    const bStarts = normalize(b.name).startsWith(needle) ? 0 : 1;
    return aStarts !== bStarts ? aStarts - bStarts : a.name.localeCompare(b.name);
  });

  return ranked.slice(0, limit).map((p) => ({
    variantIds: p.variantIds,
    model: p.model,
    name: p.name,
    image: p.image,
    minPrice: p.minPrice,
    maxPrice: p.maxPrice,
  }));
}

// Other products from the same (deepest) category as the given SKU, for a
// "similar products" section on the product detail page - the newest ones
// first, excluding the product itself.
export function getSimilarProducts({ id, lang = 'sr', limit = 8 } = {}) {
  const sku = cachedProducts[lang].find((p) => p.Id === id);
  if (!sku) return [];

  const key = sku.Model || sku.Name;
  const current = cachedGroupedProducts[lang].find((p) => p.model === key);
  if (!current || current.categoryPath.length === 0) return [];

  const nodeId = current.categoryPath.join('/');
  const candidates = applyBaseFilters(cachedGroupedProducts[lang], { nodeId }).filter(
    (p) => p.model !== key,
  );

  return [...candidates].sort(SORTERS.date_desc).slice(0, limit);
}

// All SKUs sharing the same Model as the given product id (its size/color
// siblings), used to build the size/color picker on a product detail page.
export function getSiblings(id, lang = 'sr') {
  const products = cachedProducts[lang];
  const product = products.find((p) => p.Id === id);
  if (!product) {
    return [];
  }
  const key = product.Model || product.Name;
  return products.filter((p) => (p.Model || p.Name) === key);
}

// Product detail pages are addressed by Model name (e.g. "/product/BAMBOLINO")
// rather than by a specific SKU id - unlike a SKU id, a Model name never
// contains a "/" (some SKU ids do, e.g. a size of "L/XL" or "0/3M", which
// broke the old id-based route by splitting the URL into extra path
// segments). This resolves that name to one representative SKU id - the
// first one for that model - which the page then uses for its real detail
// fetch (/api/products/:id, unchanged) and re-resolves locally, without
// touching the URL, whenever the customer picks a different color/size.
export function resolveModelToId(model, lang = 'sr') {
  const product = cachedProducts[lang].find((p) => (p.Model || p.Name) === model);
  return product ? product.Id : null;
}

// Looks up a color code (e.g. "B - BL") in the Color codebook for its
// display name and swatch hex value.
export function getColorInfo(code, lang = 'sr') {
  return cachedColors[lang].find((c) => c.Id === code) || null;
}

// Looks up a Shade code (e.g. "23") for its specific display name and swatch
// hex value - unlike getColorInfo, this distinguishes shades that share the
// same broader Color family (e.g. "Plava" vs "Rojal plava").
export function getShadeInfo(code, lang = 'sr') {
  return cachedShades[lang].find((s) => s.Id === code) || null;
}

// Total stock across warehouses for one SKU, keyed the same way as
// /api/ProductStock's ProductId - used to show each color variant's own
// stock level on the product page, not just the whole model's total.
export function getStockQty(id) {
  return cachedStockByProduct.get(id) || 0;
}

function customProductImageUrl(filename) {
  const base = process.env.PUBLIC_BACKEND_URL || 'http://localhost:3001';
  return `${base}/uploads/custom-products/${filename}`;
}

// One SKU-shaped row per color variant, plus a matching shade-codebook entry
// (Id/Name/HtmlColor, same shape Promobox's own /api/Shade returns) - merged
// into cachedShades below so the existing getShadeInfo()-based color name/
// swatch lookup in server.js's /api/products/:id route picks a custom
// product's colors up with no special-casing needed there at all.
function customProductToRows(product, lang) {
  const rows = [];
  const shades = [];
  for (const color of product.colors) {
    shades.push({ Id: color.id, Name: color.name[lang] || color.name.sr, HtmlColor: color.hex });
    // Every color always carries at least one size entry, even when the
    // product doesn't have sizes (a single one with an empty label) - that
    // entry's own `Size` field below is left undefined in that case, so the
    // existing size-dropdown logic (which only shows sizes it actually sees
    // on a variant) just never renders one, with no special-casing needed.
    for (const size of color.sizes) {
      rows.push({
        Id: `${product.id}-${color.id}-${size.id}`,
        Model: product.model,
        Name: product.model,
        Price: product.price,
        Weight: product.weight || 0,
        Color: color.id,
        Shade: color.id,
        Size: product.hasSizes ? size.label : undefined,
        CommercialPackage: 1,
        Created: product.createdAt,
      });
    }
  }
  return { rows, shades };
}

// The grouped-product shape groupByModel() produces for a Promobox model,
// built directly instead of reused through groupByModel() itself - a custom
// product has no Promobox /api/Model entry (modelInfo) or /api/Color
// codebook row for groupByModel()'s own lookups to key off of, and already
// carries everything needed (one price, an admin-picked category, named
// colors with their own hex/stock) in a single place.
function customProductToGroup(product, lang) {
  const node = getNode(product.nodeId);
  const stockQty = product.colors.reduce(
    (sum, c) => sum + c.sizes.reduce((s, sz) => s + (sz.stockQty || 0), 0),
    0,
  );
  return {
    model: product.model,
    name: product.model,
    code: product.code || null,
    description: product.description?.[lang] || product.description?.sr || null,
    minPrice: product.price,
    maxPrice: product.price,
    variantIds: product.colors.flatMap((c) => c.sizes.map((sz) => `${product.id}-${c.id}-${sz.id}`)),
    image: product.image ? customProductImageUrl(product.image) : null,
    imageHover: null,
    stockQty,
    colors: product.colors.map((c) => ({ id: c.id, name: c.name[lang] || c.name.sr, htmlColor: c.hex })),
    packageSizes: [],
    createdAt: product.createdAt,
    categoryPath: node ? node.path : [],
    inStock: stockQty > 0,
    // Lets callers that pick one product to *represent* a broader group
    // (e.g. the homepage's per-category thumbnail) exclude manually-entered
    // products from that role on purpose, via getGroupedProducts's
    // excludeCustom option - they should still appear as normal products
    // everywhere else (listings, search, their own page).
    custom: true,
  };
}

// Combines the latest Promobox data (promobox* above) with every current
// custom product into the cached* state the rest of this file (and every
// exported getter below) actually reads - always recomputed fully from both
// sources rather than appended to incrementally, so calling this twice in a
// row (e.g. once after a Promobox refresh, once right after an admin edits a
// custom product) never duplicates or leaves stale entries behind.
function rebuildCatalog() {
  const customProducts = getCustomProducts();

  for (const lang of LANGS) {
    const customRows = [];
    const customShades = [];
    for (const product of customProducts) {
      const { rows, shades } = customProductToRows(product, lang);
      customRows.push(...rows);
      customShades.push(...shades);
    }
    cachedProducts[lang] = [...promoboxProducts[lang], ...customRows];
    cachedGroupedProducts[lang] = [
      ...promoboxGroupedProducts[lang],
      ...customProducts.map((p) => customProductToGroup(p, lang)),
    ];
    cachedShades[lang] = [...promoboxShades[lang], ...customShades];
  }

  const stock = new Map(promoboxStockByProduct);
  for (const product of customProducts) {
    for (const color of product.colors) {
      for (const size of color.sizes) {
        stock.set(`${product.id}-${color.id}-${size.id}`, size.stockQty || 0);
      }
    }
  }
  cachedStockByProduct = stock;

  cachedCategoryTree = buildCategoryTree(cachedGroupedProducts.sr);
}

// Lets the admin custom-product routes (see server.js) make an add/edit/
// delete show up on the site immediately, instead of waiting up to 10
// minutes for the next Promobox refresh to happen to also pick it up.
export function syncCustomProducts() {
  rebuildCatalog();
}

export async function refreshProducts() {
  try {
    const fetched = {};
    await Promise.all(
      LANGS.map(async (lang) => {
        const [raw, colors, models, shades] = await Promise.all([
          getAllProducts(lang),
          getColors(lang),
          getModels(lang),
          getShades(lang),
        ]);
        fetched[lang] = { raw, colors, models, shades };
      }),
    );
    const stock = await getProductStock();

    const stockByProduct = new Map();
    for (const row of stock) {
      stockByProduct.set(row.ProductId, (stockByProduct.get(row.ProductId) || 0) + row.Qty);
    }
    promoboxStockByProduct = stockByProduct;

    for (const lang of LANGS) {
      const { raw, colors, models, shades } = fetched[lang];
      const modelInfo = new Map(
        models.map((m) => [
          m.Name,
          {
            image: m.Image,
            imageHover: m.ImageHover?.trim() || null,
            code: `${m.Id.slice(0, 2)}.${m.Id.slice(2)}`,
            description: m.Description,
            groupWeb1: m.GroupWeb1,
            groupWeb2: m.GroupWeb2,
            groupWeb3: m.GroupWeb3,
          },
        ]),
      );
      const colorInfo = new Map(colors.map((c) => [c.Id, c]));

      // Sorted by Id so the "first" SKU encountered per model in
      // groupByModel - which becomes that group's representative name and
      // description - is the same physical variant in both languages. Without
      // this, two separate API calls (one per culture) can return their rows
      // in different order, making the same product show e.g. a blue variant's
      // name in Serbian but a black variant's name in English.
      promoboxProducts[lang] = raw.map(stripWholesalePrice).sort((a, b) => a.Id.localeCompare(b.Id));
      promoboxGroupedProducts[lang] = groupByModel(promoboxProducts[lang], modelInfo, stockByProduct, colorInfo);
      cachedColors[lang] = colors;
      promoboxShades[lang] = shades;
    }

    rebuildCatalog();

    const unmapped = getUnmappedCombos();
    if (unmapped.length > 0) {
      console.warn(`${unmapped.length} unmapped GroupWeb combo(s) - add these to categoryTree.js's GROUPWEB_LEAF:`);
      for (const { combo, count, fallback } of unmapped) {
        console.warn(`  ${combo} (${count} product${count === 1 ? '' : 's'}) -> falling back to ${fallback ?? '(uncategorized)'}`);
      }
    }
    resetUnmappedCombos();

    lastRefreshedAt = new Date();
    console.log(
      `Product cache refreshed: ${cachedProducts.sr.length} SKUs (${cachedGroupedProducts.sr.length} products) at ${lastRefreshedAt.toISOString()}`,
    );
  } catch (err) {
    console.error('Product cache refresh failed, keeping previous data:', err.message);
  }
}

export function startProductCache() {
  setInterval(refreshProducts, REFRESH_INTERVAL_MS);
}
