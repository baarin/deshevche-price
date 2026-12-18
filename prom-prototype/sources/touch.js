const {
  classifyProduct,
  classifyProductCondition
} = require("../product-matcher");

const BASE_URL = "https://touch.com.ua/";
const SEARCH_URL = "https://touch.com.ua/search/";
const HOST = new URL(BASE_URL).hostname;

const USER_AGENT =
  "Mozilla/5.0 (compatible; DeshevchePricePrototype/1.0)";

async function fetchHtml(url) {
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(15000),
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "uk-UA,uk;q=0.9,ru;q=0.8"
    }
  });

  if (!response.ok) {
    throw new Error(`TOUCH HTTP ${response.status}: ${url}`);
  }

  return response.text();
}

function getAttribute(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = tag.match(
    new RegExp(
      `\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
      "i"
    )
  );

  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : "";
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, code) =>
      String.fromCodePoint(Number(code))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, code) =>
      String.fromCodePoint(parseInt(code, 16))
    )
    .replace(/\s+/g, " ")
    .trim();
}

function absoluteTouchUrl(href) {
  if (!href) return null;

  try {
    const url = new URL(decodeHtml(href), BASE_URL);

    if (
      url.protocol !== "https:" ||
      url.hostname !== HOST ||
      !/^\/(?:ua\/)?item\//i.test(url.pathname) ||
      /\/adv\//i.test(url.pathname)
    ) {
      return null;
    }

    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function normalizeProductUrl(value) {
  const url = absoluteTouchUrl(value);

  if (!url) return null;

  const parsed = new URL(url);
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");

  return parsed.toString();
}

function extractProductLinks(html) {
  const links = new Map();

  for (const match of html.matchAll(/<a\b[^>]*>/gi)) {
    const href = getAttribute(match[0], "href");
    const url = normalizeProductUrl(href);

    if (url) {
      links.set(url, url);
    }
  }

  return [...links.values()];
}

function isProductType(value) {
  const types = Array.isArray(value) ? value : [value];

  return types.some(type =>
    String(type || "").split("/").pop().toLowerCase() === "product"
  );
}

function collectProducts(value, products = []) {
  if (!value || typeof value !== "object") return products;

  if (Array.isArray(value)) {
    for (const item of value) {
      collectProducts(item, products);
    }
    return products;
  }

  if (isProductType(value["@type"])) {
    products.push(value);
  }

  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      collectProducts(child, products);
    }
  }

  return products;
}

function extractJsonLdProducts(html) {
  const products = [];

  for (const match of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  )) {
    try {
      const data = JSON.parse(match[1].trim());
      collectProducts(data, products);
    } catch {
      // Пропускаем некорректный JSON-LD.
    }
  }

  return products;
}

function extractOffers(value) {
  if (!value) return [];

  const offers = Array.isArray(value) ? value : [value];
  const result = [];

  for (const offer of offers) {
    if (!offer || typeof offer !== "object") continue;

    const type = Array.isArray(offer["@type"])
      ? offer["@type"]
      : [offer["@type"]];

    const isAggregate = type.some(item =>
      String(item || "").split("/").pop().toLowerCase() === "aggregateoffer"
    );

    if (isAggregate && offer.offers) {
      result.push(...extractOffers(offer.offers));
      continue;
    }

    const isOffer = type.some(item =>
      String(item || "").split("/").pop().toLowerCase() === "offer"
    );

    if (isOffer) {
      result.push(offer);
    }
  }

  return result;
}

function parsePrice(value) {
  const normalized = String(value ?? "")
    .replace(/\s+/g, "")
    .replace(",", ".");

  const price = Number(normalized);

  return Number.isFinite(price) && price > 0 ? price : null;
}

function isInStock(value) {
  return /(?:^|\/)InStock\/?$/i.test(
    String(value || "").trim()
  );
}

function getSellerName(seller) {
  if (typeof seller === "string") return seller.trim();

  if (seller && typeof seller === "object") {
    return String(seller.name || "").trim();
  }

  return "TOUCH";
}

function parseTouchProduct(html, pageUrl, query) {
  const products = extractJsonLdProducts(html);
  const results = [];

  for (const product of products) {
    const title = decodeHtml(product.name || "");

    if (!title) continue;

    const description = decodeHtml(product.description || "");
    const offers = extractOffers(product.offers);

    for (const offer of offers) {
      const availability = String(offer.availability || "").trim();

      if (!isInStock(availability)) continue;

      const currency = String(
        offer.priceCurrency || ""
      ).toUpperCase();

      if (currency !== "UAH") continue;

      const price = parsePrice(offer.price);

      if (!price) continue;

      const url = normalizeProductUrl(
        offer.url || product.url || pageUrl
      );

      if (!url) continue;

      const normalized = {
        title,
        description,
        price,
        currency,
        url,
        seller: getSellerName(offer.seller),
        availability,
        itemCondition: offer.itemCondition || product.itemCondition || "",
        listingTitle: title
      };

      const match = classifyProduct(normalized, query);

      if (match.status !== "match") continue;

      const condition = classifyProductCondition(normalized);

      results.push({
        ...normalized,
        condition:
          condition === "unknown" &&
          /(?:^|\/)NewCondition\/?$/i.test(
            String(normalized.itemCondition)
          )
            ? "new"
            : condition,
        source: "TOUCH"
      });
    }
  }

  return results;
}

async function searchTouch(query) {
  const searchUrl = new URL(SEARCH_URL);
  searchUrl.searchParams.set("q", query);

  const html = await fetchHtml(searchUrl.toString());
  const products = parseTouchProduct(html, searchUrl.toString(), query);

  const unique = new Map();
  for (const product of products) {
    const key = normalizeProductUrl(product.url);
    if (!unique.has(key)) unique.set(key, product);
  }

  return [...unique.values()].sort((a, b) => a.price - b.price);
}
module.exports = {
  searchTouch,
  parseTouchProduct
};


